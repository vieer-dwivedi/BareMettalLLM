// Context compression and recall (fake LLM server, VS Code mocked): node test/context.js
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llmext-ctx-'));
const CFG = { model: 'fake', systemPrompt: 'test', autoApprove: true, maxHistoryMessages: 8, contextWindow: 4096 };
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

const c = require('../src/compress');
const ctx = require('../src/context');
const { ChatViewProvider } = require('../src/chatView');

const bigCode = '```python\n' + 'value = compute_something(index)\n'.repeat(120) + '```';
const history = [
  { role: 'user', content: 'The postgres database listens on port 5433, not the default.' },
  { role: 'assistant', content: 'Understood, port 5433 for postgres.' }
];
for (let i = 0; i < 40; i++) {
  history.push(
    { role: 'user', content: `Explain widget number ${i} ` + 'with plenty of detail. '.repeat(20) },
    { role: 'assistant', content: `Widget ${i}:\n${bigCode}\n` + 'More explanation here. '.repeat(30) }
  );
}

const build = (text, extra = {}) =>
  c.buildContext({
    text,
    state: { messages: history, summary: 'Goal: build widgets. '.repeat(100) },
    memory: Array.from({ length: 80 }, (_, i) => `- note ${i} about styling`).join('\n') + '\n- deploy target is kubernetes',
    rules: 'RULES '.repeat(100),
    folder: 'Workspace folder: x',
    tree: 'src/file.py\n'.repeat(100),
    fixedTokens: 800,
    contextWindow: 4096,
    maxHistory: 8,
    ...extra
  });

(async () => {
  // 1. A huge history still fits the budget.
  const out = build('which port does the postgres database use?');
  const size = 800 + c.tokens(out.system) + c.totalTokens(out.history) + c.tokens(out.userContent);
  const full = c.totalTokens(history);
  assert.ok(size <= out.inputBudget, `${size} > ${out.inputBudget}`);
  assert.ok(out.history.length >= 2 && out.history.length <= 8);
  assert.strictEqual(out.history[0].role, 'user');
  console.log(`budget OK: ~${full} tokens of history -> ~${size} tokens request (limit ${out.inputBudget})`);

  // 2. The old, relevant turn is recalled; unrelated questions recall nothing.
  assert.ok(out.userContent.includes('5433') && out.userContent.endsWith('which port does the postgres database use?'));
  assert.strictEqual(build('thanks, continue').userContent, 'thanks, continue');
  assert.ok(build('what is the kubernetes setup?').system.includes('deploy target is kubernetes'));
  console.log('recall + memory selection OK');

  // 3. Old code blocks are replaced by a placeholder.
  assert.match(c.stripCode(bigCode), /^\[code omitted: python, 120 lines\]$/);
  assert.ok(!out.history.slice(0, -2).some((m) => m.content.includes('compute_something')));
  console.log('compaction OK');

  // 4. Tool rounds inside one turn are shrunk without breaking call/result pairs.
  const call = (id, content) => ({
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name: 'create_file', arguments: JSON.stringify({ path: 'a', content }) } }]
  });
  const convo = [
    { role: 'user', content: 'old question '.repeat(100) },
    { role: 'assistant', content: 'old answer '.repeat(100) },
    { role: 'user', content: 'CURRENT REQUEST' },
    call('1', 'x'.repeat(5000)),
    { role: 'tool', tool_call_id: '1', content: 'y'.repeat(9000) },
    call('2', 'short'),
    { role: 'tool', tool_call_id: '2', content: 'z'.repeat(20000) }
  ];
  const before = JSON.stringify(convo);
  const fitted = c.fitConvo(convo, 2, 1500);
  assert.ok(c.totalTokens(fitted) <= 1500, String(c.totalTokens(fitted)));
  assert.strictEqual(JSON.stringify(convo), before, 'original must not change');
  assert.ok(fitted.some((m) => m.content === 'CURRENT REQUEST'));
  assert.deepStrictEqual(fitted.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['1', '2']);
  for (const m of fitted) for (const t of m.tool_calls || []) JSON.parse(t.function.arguments);
  assert.match(fitted.at(-1).content, /start_line/);
  console.log('in-turn fitting OK');

  // 5. A real turn: small request, background summary saved, and a new turn can interrupt a summary.
  const bodies = [];
  let hangSummary = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const b = JSON.parse(body);
      bodies.push(b);
      const isSummary = b.messages.at(-1).content.startsWith('Update the running summary');
      if (isSummary && hangSummary) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: isSummary ? 'Goal: widgets' : 'It is 5433.' } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  CFG.apiUrl = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  await ctx.saveState({ messages: structuredClone(history), summary: '', summarizedCount: 0 });

  const events = [];
  const provider = new ChatViewProvider({}, { tools: [], summary: () => '' }, { appendLine: () => {} });
  provider.view = { webview: { postMessage: (m) => events.push(m) } };
  await provider.handle('which port does the postgres database use?');
  const sent = bodies[0];
  const promptSize = c.totalTokens(sent.messages) + c.tokens(JSON.stringify(sent.tools));
  assert.ok(promptSize + sent.max_tokens <= 4096, `${promptSize} + ${sent.max_tokens}`);
  assert.ok(sent.messages.at(-1).content.includes('5433'));
  assert.ok(events.some((e) => e.type === 'context'));
  assert.strictEqual(provider.busy, false, 'input is free while summarizing');
  await provider.summaryJob.promise;
  let state = await ctx.loadState();
  assert.strictEqual(state.summary, 'Goal: widgets');
  assert.ok(state.summarizedCount > 0 && state.summarizedCount < state.messages.length);
  assert.strictEqual(state.messages.length, history.length + 2, 'full history stays on disk');
  assert.strictEqual(state.messages.at(-2).content, 'which port does the postgres database use?');
  assert.ok(c.totalTokens(bodies[1].messages) < 3000, 'summary request fits too');
  console.log('request size + background summary OK');

  hangSummary = true;
  await provider.handle('first');
  await provider.handle('second');
  state = await ctx.loadState();
  assert.deepStrictEqual(state.messages.slice(-4).map((m) => m.content), ['first', 'It is 5433.', 'second', 'It is 5433.']);
  await provider.abortAndWait();
  console.log('summary interrupted safely OK');

  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL CONTEXT TESTS OK');
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
