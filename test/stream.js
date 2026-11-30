// Streaming + stability test with a fake LLM server (VS Code mocked): node test/stream.js
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llmext-stream-'));
const CFG = { model: 'fake', systemPrompt: 'test', autoApprove: true, maxHistoryMessages: 8, maxToolSteps: 5 };

const vscodeMock = {
  Uri: { file: (p) => ({ fsPath: p }), joinPath: (u, ...s) => ({ fsPath: path.join(u.fsPath, ...s) }) },
  FileType: { File: 1, Directory: 2 },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: tmp } }],
    getConfiguration: () => ({ get: (k, d) => (k in CFG ? CFG[k] : d) }),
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

const { callLlm } = require('../src/llm');
const { ChatViewProvider } = require('../src/chatView');
const ctx = require('../src/context');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const queue = []; // one handler per expected request
const bodies = [];

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const sseHead = (res) => res.writeHead(200, { 'Content-Type': 'text/event-stream' });
const sse = (...parts) => (res) => {
  sseHead(res);
  res.end(parts.join('') + 'data: [DONE]\n\n');
};
const hang = (text) => (res) => {
  sseHead(res);
  res.write(chunk({ content: text }));
};

const server = http.createServer((req, res) => {
  if (req.method === 'GET') {
    // Model list
    if (req.url !== '/v1/models') {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'b-model' }, { id: 'a-model' }] }));
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    bodies.push(JSON.parse(body));
    const next = queue.shift();
    if (!next) {
      res.writeHead(400);
      return res.end('unexpected request');
    }
    next(res);
  });
});

let events = [];
const makeProvider = () => {
  const p = new ChatViewProvider({}, { tools: [], summary: () => '' }, { appendLine: () => {} });
  p.view = { webview: { postMessage: (m) => events.push(m) } };
  return p;
};
const ofType = (t) => events.filter((e) => e.type === t);
async function waitFor(fn) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error('timed out waiting');
}
const user = [{ role: 'user', content: 'hi' }];

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  CFG.apiUrl = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;

  // 1. Text arrives in pieces; one UTF-8 character and one line are split across network packets.
  queue.push(async (res) => {
    sseHead(res);
    const bytes = Buffer.from(chunk({ content: 'Hel' }) + chunk({ content: 'lo \u{1F600}' }) + chunk({}, 'stop'));
    const cut = bytes.indexOf(Buffer.from('\u{1F600}')) + 2;
    res.write(bytes.subarray(0, 10));
    await sleep(20);
    res.write(bytes.subarray(10, cut));
    await sleep(20);
    res.end(Buffer.concat([bytes.subarray(cut), Buffer.from('data: [DONE]\r\n\r\n')]));
  });
  const deltas = [];
  let r = await callLlm(user, [], '', { onDelta: (d) => deltas.push(d) });
  assert.strictEqual(r.content, 'Hello \u{1F600}');
  assert.strictEqual(deltas.length, 2);
  assert.strictEqual(bodies.at(-1).stream, true);
  console.log('streaming + split packets OK');

  // 2. Tool call split into fragments, plus two calls that reuse the same index.
  queue.push(
    sse(
      chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{"pa' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"x"}' } }] }),
      chunk({ tool_calls: [{ index: 0, id: 'b', function: { name: 'list_directory', arguments: '{}' } }] }, 'tool_calls')
    )
  );
  r = await callLlm(user, [], '');
  assert.deepStrictEqual(r.tool_calls.map((c) => [c.id, c.function.name, c.function.arguments]), [
    ['a', 'read_file', '{"path":"x"}'],
    ['b', 'list_directory', '{}']
  ]);
  console.log('tool call fragments OK');

  // 2b. Tool calls written as text (qwen2.5-coder) are recognised and never shown as chat text.
  const defs = [{ type: 'function', function: { name: 'create_file', parameters: {} } }];
  const call = '{"name": "create_file", "arguments": {"path": "x.py", "content": "print(1)"}}';
  for (const text of [call, '```json\n' + call + '\n```', `<tool_call>\n${call}\n</tool_call>`]) {
    queue.push(sse(...[...text].map((c) => chunk({ content: c })), chunk({}, 'stop')));
    let shownText = '';
    r = await callLlm(user, defs, '', { onDelta: (d) => (shownText += d) });
    assert.strictEqual(r.tool_calls?.[0].function.name, 'create_file', text);
    assert.strictEqual(shownText, '', text);
  }
  // Ordinary answers, quoted examples and unknown tools stay as text.
  for (const text of ['Example:\n' + call, '```json\n{"a": 1}\n```', '{"name": "other", "arguments": {}}', '```py\nprint(1)\n```', '{']) {
    queue.push(sse(...[...text].map((c) => chunk({ content: c })), chunk({}, 'stop')));
    let shownText = '';
    r = await callLlm(user, defs, '', { onDelta: (d) => (shownText += d) });
    assert.strictEqual(r.tool_calls, undefined, text);
    assert.strictEqual(shownText, text);
  }
  console.log('text tool calls OK');

  // 3. Server without streaming support.
  queue.push((res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'plain' } }] }));
  });
  assert.strictEqual((await callLlm(user, [], '')).content, 'plain');
  console.log('non-streaming fallback OK');

  // 4. Retries: 503, then a repeat loop in the middle of a stream.
  queue.push((res) => {
    res.writeHead(503);
    res.end('busy');
  });
  queue.push((res) => {
    sseHead(res);
    res.end(chunk({ content: 'aaaa' }) + 'data: {"error":{"message":"token repeat limit reached"}}\n\n');
  });
  queue.push(sse(chunk({ content: 'good' }, 'stop')));
  const retries = [];
  r = await callLlm(user, [], '', { onRetry: (m) => retries.push(m) });
  assert.strictEqual(r.content, 'good');
  assert.strictEqual(retries.length, 2);
  assert.strictEqual(bodies.at(-1).temperature, 0.7);
  console.log('retries OK');

  // 5. Connection ends early: an error, not a silently short answer.
  queue.push((res) => {
    sseHead(res);
    res.end(chunk({ content: 'half' }));
  });
  await assert.rejects(() => callLlm(user, [], ''), (e) => /before the reply was complete/.test(e.message) && e.partial === 'half');
  console.log('truncated stream detected OK');

  // 6. Full turn: tool call, then a streamed answer.
  let provider = makeProvider();
  queue.push(
    sse(
      chunk(
        { tool_calls: [{ index: 0, id: 'c1', function: { name: 'create_file', arguments: '{"path":"a.txt","content":"hi there"}' } }] },
        'tool_calls'
      )
    )
  );
  queue.push(sse(chunk({ content: 'Created ' }), chunk({ content: 'a.txt.' }, 'stop')));
  await provider.handle('create a file a.txt');
  assert.strictEqual(fs.readFileSync(path.join(tmp, 'a.txt'), 'utf8'), 'hi there');
  assert.strictEqual(ofType('stream_end').at(-1).text, 'Created a.txt.');
  assert.strictEqual(ofType('assistant').length, 0, 'answer must not be shown twice');
  assert.strictEqual((await ctx.loadState()).messages.length, 2);
  console.log('agent turn with streaming OK');

  // 7. Re-created webview during a reply, then Stop: partial text is restored and saved.
  events = [];
  queue.push(hang('partial answer'));
  let turn = provider.handle('tell me a story');
  await waitFor(() => ofType('delta').length);
  events = [];
  await provider.onMessage({ type: 'ready' });
  assert.strictEqual(ofType('user')[0].text, 'tell me a story');
  assert.strictEqual(ofType('delta')[0].text, 'partial answer');
  assert.strictEqual(ofType('busy').at(-1).value, true);
  await provider.onMessage({ type: 'stop' });
  await turn;
  assert.strictEqual((await ctx.loadState()).messages.at(-1).content, 'partial answer\n\n(stopped)');
  assert.strictEqual(ofType('busy').at(-1).value, false);
  assert.strictEqual(ofType('error').length, 0);
  console.log('replay + stop OK');

  // 8. Stop while an approval box is open.
  events = [];
  CFG.autoApprove = false;
  queue.push(
    sse(chunk({ tool_calls: [{ index: 0, id: 'c2', function: { name: 'run_command', arguments: '{"command":"echo no"}' } }] }, 'tool_calls'))
  );
  turn = provider.handle('run echo');
  await waitFor(() => ofType('approval').length);
  provider.stop();
  await turn;
  assert.strictEqual(ofType('tool').at(-1).status, 'stopped');
  assert.strictEqual(provider.busy, false);
  CFG.autoApprove = true;
  console.log('stop during approval OK');

  // 9. New chat while streaming must not bring the old conversation back.
  events = [];
  queue.push(hang('old'));
  turn = provider.handle('long question');
  await waitFor(() => ofType('delta').length);
  await provider.abortAndWait();
  await ctx.clearContext();
  await provider.reset();
  assert.strictEqual((await ctx.loadState()).messages.length, 0);
  assert.strictEqual(ofType('history').at(-1).messages.length, 0);
  console.log('new chat during reply OK');

  // 10. An LLM error keeps the question in the saved context.
  events = [];
  queue.push((res) => {
    res.writeHead(401);
    res.end('nope');
  });
  await provider.handle('hello again');
  assert.match(ofType('error')[0].text, /401/);
  assert.strictEqual((await ctx.loadState()).messages[0].content, 'hello again');
  console.log('error handling OK');

  // 11. Model list and switching.
  events = [];
  await provider.onMessage({ type: 'refreshModels' });
  assert.deepStrictEqual(ofType('models')[0].models, ['a-model', 'b-model']);
  assert.strictEqual(ofType('models')[0].selected, 'fake');
  vscodeMock.ConfigurationTarget = { Global: 1, Workspace: 2 };
  const getConfiguration = vscodeMock.workspace.getConfiguration;
  let savedTarget;
  vscodeMock.workspace.getConfiguration = () => ({
    ...getConfiguration(),
    inspect: () => ({}),
    update: async (k, v, target) => {
      CFG[k] = v;
      savedTarget = target;
    }
  });
  await provider.onMessage({ type: 'setModel', model: 'b-model' });
  assert.deepStrictEqual([CFG.model, savedTarget], ['b-model', 1]);
  queue.push(sse(chunk({ content: 'ok' }, 'stop')));
  await provider.handle('which model');
  assert.strictEqual(bodies.at(-1).model, 'b-model');
  console.log('model list + switching OK');

  assert.strictEqual(queue.length, 0);
  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL STREAM TESTS OK');
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
