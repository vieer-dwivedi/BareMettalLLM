// No-rewrite-loop and approval-mode tests (fake LLM server, VS Code mocked): node test/loop.js
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llmext-loop-'));
const CFG = { model: 'fake', systemPrompt: 'test', approvalMode: 'manual', maxToolSteps: 15, pace: 'instant', autoContinue: true };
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
const bodies = []; // what the model was sent, request by request
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    requests++;
    try {
      bodies.push(JSON.parse(raw));
    } catch {
      /* not JSON */
    }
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

  // 9. A tool call written as a ```json block inside a reply is run. The bubble keeps only the prose.
  const embedded =
    'First I will create the file:\n```json\n{"name": "create_file", "arguments": {"path": "emb.py", "content": "print(9)"}}\n```\nThis makes the file.';
  await turn('create emb.py', { content: embedded }, { content: 'Done: emb.py is ready.' });
  assert.strictEqual(read('emb.py'), 'print(9)');
  const spoken = events.find((e) => e.type === 'stream_end' && e.text);
  assert.ok(spoken && /First I will create the file/.test(spoken.text), 'the prose stays');
  assert.ok(!/"name"/.test(spoken.text), 'the JSON is cut out of the bubble');
  const { extractEmbeddedToolCalls } = require('../src/llm');
  const names = new Set(['create_file', 'run_command']);
  const mixed =
    'Install:\n```bash\npip install flask\n```\nThen:\n```json\n{"name": "run_command", "arguments": {"command": "echo hi"}}\n```\nDone.';
  const found = extractEmbeddedToolCalls(mixed, names);
  assert.strictEqual(found.calls.length, 1);
  assert.strictEqual(found.calls[0].function.name, 'run_command');
  assert.ok(found.prose.includes('pip install flask') && !found.prose.includes('"name"'));
  assert.strictEqual(extractEmbeddedToolCalls('```json\n{"name": "rm_rf", "arguments": {}}\n```', names).calls.length, 0);
  assert.strictEqual(extractEmbeddedToolCalls('```json\n{"name": "run_command", "arguments": "x"}\n```', names).calls.length, 0);
  console.log('tool call inside a reply is run OK');

  // 10. ...but not when the person only asks a question about it.
  await turn('how do I write a file with the create_file tool?', {
    content: 'Like this:\n```json\n{"name": "create_file", "arguments": {"path": "nope.py", "content": "x"}}\n```'
  });
  assert.ok(!fs.existsSync(path.join(tmp, 'nope.py')));
  console.log('questions do not run examples OK');

  // 11. The reply says what comes next but does not do it: the extension asks the model to carry on.
  const before = bodies.length;
  await turn(
    'create step1.py and then a venv',
    toolCall('create_file', { path: 'step1.py', content: 'print(1)' }),
    { content: "Created step1.py. Next, let's create the virtual environment." },
    toolCall('run_command', { command: 'echo venv' }),
    { content: 'The venv step is done.' }
  );
  assert.strictEqual(requests, 4);
  assert.strictEqual(count('approval'), 1, 'run_command still asks');
  assert.ok(events.some((e) => e.type === 'note' && /Continuing/.test(e.text)));
  assert.match(JSON.stringify(bodies[before + 2].messages.at(-1)), /Continue now/);
  const saved = JSON.parse(read('.llm-context/conversation.json')).messages.at(-1).content;
  assert.match(saved, /Next, let's create the virtual environment/);
  assert.match(saved, /The venv step is done/);
  console.log('auto-continue OK');

  // 12. A model that only ever announces is asked a few times, then the turn ends.
  repeatForever = { content: 'Next, I will create the file for the venv.' };
  await turn('create a file for the venv');
  assert.strictEqual(requests, 4, `${requests} requests`);
  repeatForever = null;
  console.log('auto-continue is limited OK');

  // 13. Explanations and questions are not nudged, and the setting can turn it off.
  await turn('how do I set up flask?', { content: "First, install Flask. Next, let's create app.py and run it." });
  assert.strictEqual(requests, 1);
  CFG.autoContinue = false;
  await turn('create a file for the venv', { content: 'Next, I will create the file.' });
  assert.strictEqual(requests, 1);
  CFG.autoContinue = true;
  await turn('create a file for it', { content: 'Let me know if you want me to add tests.' });
  assert.strictEqual(requests, 1, 'an offer to the user is not an announcement');
  console.log('no nudge for questions and offers OK');

  // 14. "continue" becomes a clear instruction for the model; the chat still shows "continue".
  const b2 = bodies.length;
  await turn('continue', toolCall('create_file', { path: 'c.py', content: 'print(3)' }), { content: 'Done.' });
  assert.strictEqual(read('c.py'), 'print(3)');
  assert.match(JSON.stringify(bodies[b2].messages.at(-1)), /Continue with the plan/);
  assert.strictEqual(JSON.parse(read('.llm-context/conversation.json')).messages.at(-2).content, 'continue');
  console.log('continue OK');

  // 15. Pace: a pause between steps that Stop can end, and a choice that is saved.
  CFG.pace = 'smooth';
  let t0 = Date.now();
  await provider.pause(new AbortController().signal);
  assert.ok(Date.now() - t0 >= 200, 'smooth pace pauses between steps');
  CFG.pace = 'instant';
  t0 = Date.now();
  await provider.pause(new AbortController().signal);
  assert.ok(Date.now() - t0 < 100, 'instant does not pause');
  CFG.pace = 'slow';
  const stopper = new AbortController();
  setTimeout(() => stopper.abort(), 50);
  t0 = Date.now();
  await assert.rejects(provider.pause(stopper.signal), /Stopped/);
  assert.ok(Date.now() - t0 < 1000, 'Stop ends the pause at once');
  CFG.pace = 'instant';
  events = [];
  await provider.onMessage({ type: 'setPace', value: 'human' });
  assert.strictEqual(CFG.pace, 'human');
  assert.strictEqual(events.filter((e) => e.type === 'pace').at(-1).value, 'human');
  await provider.onMessage({ type: 'setPace', value: 'bogus' });
  await provider.onMessage({ type: 'setPace', value: 'constructor' });
  assert.strictEqual(CFG.pace, 'human', 'unknown values are ignored');
  CFG.pace = 'instant';
  console.log('pace OK');

  // 16. The reported case: a plan, then a fenced (and wrong) create_file call for the venv. It runs, the
  // error points the model to run_command, and the turn goes on instead of stopping.
  const reported =
    "Created main.py with a Flask web app. Next, let's create a Python virtual environment and a requirements.txt file.\n\n" +
    '1. Create the virtual environment.\n2. Activate the virtual environment.\n3. Install Flask.\n4. Create requirements.txt.\n\n' +
    "Let's start by creating the virtual environment.\n\n" +
    '```\n{"name": "create_file", "arguments": {"content":"", "path":"venv", "overwrite":true}}\n```\n\n' +
    'This will create a new directory named `venv` for the virtual environment.';
  await turn(
    'create a flask app main2.py and a venv for it',
    toolCall('create_file', { path: 'main2.py', content: 'print(1)' }),
    { content: reported },
    toolCall('run_command', { command: 'echo venv-created' }),
    { content: 'The virtual environment step is done.' }
  );
  assert.strictEqual(requests, 4, `${requests} requests`);
  const failed = events.find((e) => e.type === 'tool' && e.status === 'error');
  assert.ok(failed && /run_command/.test(failed.result), 'the error tells the model to use run_command');
  assert.ok(events.some((e) => e.type === 'tool' && e.name === 'run_command' && e.status === 'done'));
  assert.ok(!events.some((e) => e.type === 'stream_end' && /"name"/.test(e.text || '')), 'no JSON in the chat');
  console.log('reported case OK');

  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL LOOP TESTS OK');
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
