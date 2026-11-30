// Smoke test (no VS Code needed): node test/smoke.js
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llmext-'));

const vscodeMock = {
  Uri: {
    file: (p) => ({ fsPath: p }),
    joinPath: (u, ...s) => ({ fsPath: path.join(u.fsPath, ...s) })
  },
  FileType: { File: 1, Directory: 2 },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: tmp } }],
    getConfiguration: () => ({ get: (_k, d) => d }),
    fs: {
      readFile: async (u) => fs.promises.readFile(u.fsPath),
      writeFile: async (u, b) => fs.promises.writeFile(u.fsPath, b),
      createDirectory: async (u) => fs.promises.mkdir(u.fsPath, { recursive: true }),
      stat: async (u) => fs.promises.stat(u.fsPath),
      readDirectory: async (u) =>
        (await fs.promises.readdir(u.fsPath, { withFileTypes: true })).map((e) => [e.name, e.isDirectory() ? 2 : 1])
    }
  }
};
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  return req === 'vscode' ? vscodeMock : origLoad.call(this, req, ...rest);
};

const { getBuiltinTools } = require('../src/tools');
const { McpManager } = require('../src/mcp');

(async () => {
  const t = Object.fromEntries(getBuiltinTools().map((x) => [x.name, x]));

  console.log(await t.create_file.run({ path: 'a/b.txt', content: 'hello world' }));
  await assert.rejects(() => t.create_file.run({ path: 'a/b.txt', content: 'x' }), /already exists/);
  console.log(await t.edit_file.run({ path: 'a/b.txt', old_string: 'world', new_string: 'there' }));
  assert.strictEqual(await t.read_file.run({ path: 'a/b.txt' }), 'hello there');
  assert.ok((await t.list_directory.run({ path: '.' })).includes('a/'));
  await assert.rejects(() => t.read_file.run({ path: '../../etc/passwd' }), /outside the workspace/);
  assert.ok((await t.run_command.run({ command: 'echo hi' })).includes('hi'));
  console.log('built-in tools OK');

  // New guards: empty content is rejected, memory + tree work
  await assert.rejects(() => t.create_file.run({ path: 'empty.py', content: '' }), /content is empty/);
  await assert.rejects(() => t.create_file.run({ path: 'obj.py', content: { type: 'string' } }), /content is empty/);
  assert.ok(!fs.existsSync(path.join(tmp, 'empty.py')));
  console.log(await t.remember.run({ note: 'User prefers type hints' }));
  assert.ok(fs.readFileSync(path.join(tmp, '.llm-context', 'memory.md'), 'utf8').includes('type hints'));
  const tree = await require('../src/tools').workspaceTree();
  assert.ok(tree.includes('a/') && !tree.includes('.llm-context'));
  console.log('guards, memory, tree OK');

  // Mock MCP server: first call answers as JSON, tools/call answers as SSE.
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const m = JSON.parse(body);
      if (m.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's1' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26' } }));
      }
      if (m.method === 'notifications/initialized') {
        res.writeHead(202);
        return res.end();
      }
      if (m.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: m.id,
            result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }] }
          })
        );
      }
      if (m.method === 'tools/call') {
        assert.strictEqual(req.headers['mcp-session-id'], 's1');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const out = { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo:' + JSON.stringify(m.params.arguments) }] } };
        return res.end(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;

  const mgr = new McpManager(() => {});
  await mgr.load({ demo: { url } });
  assert.strictEqual(mgr.tools.length, 1);
  assert.strictEqual(mgr.tools[0].name, 'demo__echo');
  assert.strictEqual(await mgr.tools[0].run({ x: 1 }), 'echo:{"x":1}');
  console.log('MCP HTTP client OK:', mgr.summary());

  mgr.dispose();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL OK');
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
