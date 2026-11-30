// No-rewrite-loop and approval-mode tests (fake LLM server, VS Code mocked): node test/loop.js
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llmext-loop-'));
const CFG = { model: 'fake', systemPrompt: 'test', approvalMode: 'manual', maxToolSteps: 15 };
const vscodeMock = {
  Uri: { file: (p) => ({ fsPath: p }), joinPath: (u, ...s) => ({ fsPath: path.join(u.fsPath, ...s) }) },
  FileType: { File: 1, Directory: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: tmp } }],
    getConfiguration: () => ({
      get: (k, d) => (k in CFG ? CFG[k] : d),
      inspect: () => ({}),
      update: async (k, v) => (CFG[k] = v)
    }),
    fs: {
      readFile: async (u) => fs.promises.readFile(u.fsPath),
      writeFile: async (u, b) => fs.promises.writeFile(u.fsPath, b),
      createDirectory: async (u) => fs.promises.mkdir(u.fsPath, { recursive: true }),
      stat: async (u) => fs.promises.stat(u.fsPath),
      delete: async (u) => fs.promises.rm(u.fsPath, { force: true }),
      readDirectory: async (u) =>
        (await fs.promises.readdir(u.fsPath, { withFileTypes: true })).map((e) => [e.name, e.isDirectory() ? 2 : 1])
    }
  }
};
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  return req === 'vscode' ? vscodeMock : origLoad.call(this, req, ...rest);
};

const { ChatViewProvider } = require('../src/chatView');
const { recoverWrite } = require('../src/recover');

const queue = [];
let requests = 0;
let repeatForever = null;
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    requests++;
    const next = queue.shift() || repeatForever || { content: 'unexpected' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: next, finish_reason: next.finish || 'stop' }] }));
  });
});

const toolCall = (name, args) => ({
  content: null,
  tool_calls: [{ id: `c${Math.random()}`, function: { name, arguments: JSON.stringify(args) } }]
});

let events = [];
let answer = true; // how the user answers approval boxes
const provider = new ChatViewProvider({}, { tools: [], summary: () => '' }, { appendLine: () => {} });
provider.view = {
  webview: {
    postMessage: (m) => {
      events.push(m);
      if (m.type === 'approval') setImmediate(() => provider.onMessage({ type: 'approve', id: m.id, ok: answer }));
    }
  }
};
const count = (type) => events.filter((e) => e.type === type).length;
const read = (f) => fs.readFileSync(path.join(tmp, f), 'utf8');
async function turn(text, ...replies) {
  events = [];
  requests = 0;
  queue.push(...replies);
  await provider.handle(text);
  await provider.cancelSummary();
}

const flask = 'from flask import Flask, jsonify\nimport random\n\napp = Flask(__name__)\n';
const reply = { content: '```python\n' + flask + '```' };
const ask = 'can you create a python webapp at path /main.py it should return random number at path /';

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  CFG.apiUrl = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;

  // 1. The reported case: code in chat instead of a tool call. One request only, nothing discarded.
  await turn(ask, reply);
  assert.strictEqual(requests, 1, 'the model must not be asked to rewrite');
  assert.strictEqual(count('approval'), 1);
  assert.strictEqual(count('stream_discard'), 0);
  assert.strictEqual(read('main.py'), flask);
  console.log('code in chat is saved without regenerating OK');

  // 2. Denied: nothing is written, still one request.
  answer = false;
  await turn('create a python file other.py', reply);
  assert.strictEqual(requests, 1);
  assert.ok(!fs.existsSync(path.join(tmp, 'other.py')));
  answer = true;
  console.log('deny OK');

  // 3. Auto-write: new files need no approval, replacing an existing file still does.
  await provider.onMessage({ type: 'setApprovalMode', value: 'autoWrite' });
  assert.strictEqual(CFG.approvalMode, 'autoWrite');
  await turn('create auto.py', toolCall('create_file', { path: '/auto.py', content: 'print(1)' }), { content: 'Done.' });
  assert.strictEqual(count('approval'), 0);
  assert.strictEqual(read('auto.py'), 'print(1)');
  await turn('update main.py', { content: '```python\nprint("snippet")\n```' });
  assert.strictEqual(count('approval'), 1);
  console.log('auto-write OK');

  // 4. Auto-write still asks for commands and for editor/git folders.
  answer = false;
  await turn('run it', toolCall('run_command', { command: 'echo x' }), { content: 'ok' });
  assert.strictEqual(count('approval'), 1);
  await turn('settings', toolCall('create_file', { path: 'a/../.vscode/tasks.json', content: '{}' }), { content: 'ok' });
  assert.strictEqual(count('approval'), 1);
  assert.ok(!fs.existsSync(path.join(tmp, '.vscode')));
  answer = true;
  console.log('auto-write safety OK');

  // 5. A model that keeps rewriting the same file is stopped.
  repeatForever = toolCall('create_file', { path: 'loop.py', content: 'print(2)', overwrite: true });
  await turn('create loop.py');
  assert.ok(requests <= 3, `${requests} requests`);
  assert.strictEqual(count('tool'), 2, 'written once (running + done)');
  let n = 0;
  Object.defineProperty(repeatForever, 'tool_calls', {
    get: () => toolCall('create_file', { path: 'loop2.py', content: `print(${n++})`, overwrite: true }).tool_calls,
    enumerable: true
  });
  await turn('create loop2.py');
  assert.ok(requests <= 3, `${requests} requests`);
  assert.strictEqual(read('loop2.py'), 'print(0)');
  // The same failing call is not retried for ever either.
  repeatForever = toolCall('read_file', { path: 'missing.py' });
  await turn('read missing.py');
  assert.ok(requests <= 5, `${requests} requests`);
  repeatForever = null;
  console.log('repeat guard OK');

  // 6. Cut-off or ambiguous code is never written.
  await turn('create cut.py', { content: reply.content, finish: 'length' });
  assert.ok(!fs.existsSync(path.join(tmp, 'cut.py')));
  assert.strictEqual(recoverWrite('create x.py', '```python\nprint(1)'), null);
  assert.strictEqual(recoverWrite('create x.py and y.py', reply.content), null);
  assert.strictEqual(recoverWrite('create x.py', reply.content + '\n' + reply.content), null);
  assert.strictEqual(recoverWrite('create a node.js app', '```js\n1\n```'), null);
  assert.strictEqual(recoverWrite('write app.py', '```bash\npip install flask\n```'), null);
  assert.strictEqual(recoverWrite('make an app', 'Save as `app.py`:\n' + reply.content).path, 'app.py');
  console.log('ambiguous code is not written OK');

  // 7. Follow-up "save it as ..." uses the code from the previous reply.
  await turn('write a hello function', { content: '```python\ndef hello():\n    pass\n```' });
  await turn('save it as hello.py', { content: 'Sure.' });
  assert.match(read('hello.py'), /def hello/);
  console.log('save it as OK');

  // 8. A text tool call with real line breaks inside the JSON string.
  await turn(
    'create raw.py',
    { content: '{"name": "create_file", "arguments": {"path": "raw.py", "content": "a = 1\nb = 2"}}' },
    { content: 'Done.' }
  );
  assert.strictEqual(read('raw.py'), 'a = 1\nb = 2');
  console.log('broken JSON tool call repaired OK');

  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL LOOP TESTS OK');
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
