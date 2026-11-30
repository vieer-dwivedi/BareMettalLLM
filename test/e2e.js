// End-to-end test against a real Ollama (VS Code is mocked):
//   docker run --rm --network host -v "$PWD":/w -w /w node:20-alpine node test/e2e.js
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llmext-e2e-'));
const CFG = {
  apiUrl: process.env.LLM_URL || 'http://127.0.0.1:11434/v1/chat/completions',
  model: process.env.LLM_MODEL || 'llama3.2:3b',
  temperature: 0.2,
  systemPrompt: 'You are a helpful coding assistant.',
  autoApprove: true,
  maxHistoryMessages: 20,
  maxToolSteps: 15
};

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

const { ChatViewProvider } = require('../src/chatView');
const ctx = require('../src/context');

const events = [];
const provider = new ChatViewProvider({}, { tools: [], summary: () => '' }, { appendLine: (m) => console.log('LOG', m) });
provider.view = {
  webview: {
    postMessage: (m) => {
      events.push(m);
      if (m.type === 'tool') console.log(`  [tool ${m.status}] ${m.name} ${m.args || ''} ${m.result ? '-> ' + m.result.slice(0, 100) : ''}`);
      if (m.type === 'note') console.log('  [note]', m.text);
      if (m.type === 'error') console.log('  [ERROR]', m.text);
      if (m.type === 'assistant') console.log('  [assistant]', m.text.slice(0, 300).replace(/\n/g, ' '));
    }
  }
};

async function turn(text) {
  console.log('\nUSER:', text);
  await provider.handle(text);
}

(async () => {
  await turn('can you create a python file to list files');
  const py = fs.readdirSync(tmp).filter((f) => f.endsWith('.py'));
  console.log('\nPython files on disk:', py);
  let ok = py.length > 0 && py.every((f) => fs.readFileSync(path.join(tmp, f), 'utf8').trim().length > 20);
  if (py.length) console.log('--- content of', py[0], '---\n' + fs.readFileSync(path.join(tmp, py[0]), 'utf8'));

  await turn('remember that I always want type hints in Python code');
  const mem = await ctx.loadMemory();
  console.log('\nMemory file:', JSON.stringify(mem));
  ok = ok && mem.length > 0;

  const before = py.length ? fs.readFileSync(path.join(tmp, py[0]), 'utf8') : '';
  await turn('update the python file so it follows my type hint preference');
  const after = py.length ? fs.readFileSync(path.join(tmp, py[0]), 'utf8') : '';
  console.log('File changed on disk:', before !== after);
  console.log('--- content after edit ---\n' + after);

  await turn('which file did you create earlier, and what does it do?');

  const state = await ctx.loadState();
  console.log('\nSaved messages:', state.messages.length, '| actions:', JSON.stringify(state.messages.flatMap((m) => m.actions || [])));
  console.log(ok ? '\nRESULT: file created with real content' : '\nRESULT: FAILED to create a file with content');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
