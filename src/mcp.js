const vscode = require('vscode');
const cp = require('child_process');

const TIMEOUT_MS = 60000;
const CLIENT_INFO = { name: 'internal-llm-assistant', version: '0.1.0' };

/** MCP over HTTP (Streamable HTTP: JSON or SSE responses). */
class HttpClient {
  constructor(url, headers) {
    this.url = url;
    this.headers = headers || {};
    this.sessionId = null;
    this.nextId = 1;
  }

  async _post(payload, expectId, canReconnect = true) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.headers
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    const res = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    // The server forgot our session (e.g. it restarted): start a new one and resend.
    if (res.status === 404 && headers['Mcp-Session-Id'] && canReconnect && payload.method !== 'initialize') {
      await res.text().catch(() => '');
      this.sessionId = null;
      const id = this.nextId++;
      await this._post({ jsonrpc: '2.0', id, method: 'initialize', params: this.initParams }, id, false);
      await this._post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, undefined, false);
      return this._post(payload, expectId, false);
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
    }
    const text = await res.text().catch(() => '');
    if (expectId === undefined) return null; // notification

    let msgs = [];
    if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
      for (const block of text.split(/\r?\n\r?\n/)) {
        const data = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n');
        if (data) {
          try {
            msgs.push(JSON.parse(data));
          } catch {
            /* ignore non-JSON events */
          }
        }
      }
    } else {
      const j = JSON.parse(text);
      msgs = Array.isArray(j) ? j : [j];
    }
    const reply = msgs.find((m) => m.id === expectId);
    if (!reply) throw new Error('No response from MCP server');
    if (reply.error) throw new Error(reply.error.message || JSON.stringify(reply.error));
    return reply.result;
  }

  request(method, params) {
    if (method === 'initialize') this.initParams = params;
    const id = this.nextId++;
    return this._post({ jsonrpc: '2.0', id, method, params }, id);
  }

  notify(method, params) {
    return this._post({ jsonrpc: '2.0', method, params });
  }

  close() {}
}

/** MCP over stdio (newline-delimited JSON-RPC). */
class StdioClient {
  constructor(command, args, env, cwd, log) {
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.log = log;
    this.proc = cp.spawn(command, args || [], {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32'
    });
    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.on('data', (d) => log(String(d).trim()));
    this.dead = null;
    const fail = (err) => {
      this.dead = err;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    };
    // Without a handler, writing to a closed pipe is an uncaught error.
    this.proc.stdin.on('error', (e) => fail(new Error('MCP process pipe closed: ' + e.message)));
    this.proc.on('error', (e) => fail(new Error('Failed to start: ' + e.message)));
    this.proc.on('exit', (code) => fail(new Error('MCP process exited with code ' + code)));
  }

  _onData(d) {
    this.buf += d.toString('utf8');
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && this.pending.has(msg.id) && (msg.result !== undefined || msg.error)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        msg.error ? p.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : p.resolve(msg.result);
      } else if (msg.method === 'ping' && msg.id !== undefined) {
        this._send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }
  }

  _send(obj) {
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params) {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this._send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async notify(method, params) {
    if (this.dead) throw this.dead;
    this._send({ jsonrpc: '2.0', method, params });
  }

  close() {
    try {
      this.proc.kill();
    } catch {
      /* already gone */
    }
  }
}

class McpManager {
  constructor(log) {
    this.log = log;
    this.clients = [];
    this.tools = [];
    this.servers = [];
    this.loading = Promise.resolve();
  }

  dispose() {
    for (const c of this.clients) c.close();
    this.clients = [];
    this.tools = [];
    this.servers = [];
  }

  /** Reloads run one at a time, so two quick reloads cannot register tools twice. */
  load(servers) {
    this.loading = this.loading.catch(() => {}).then(() => this._load(servers));
    return this.loading;
  }

  async _load(servers) {
    this.dispose();
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    for (const [name, cfg] of Object.entries(servers || {})) {
      let client = null;
      try {
        if (cfg.url) client = new HttpClient(cfg.url, cfg.headers);
        else if (cfg.command)
          client = new StdioClient(cfg.command, cfg.args, cfg.env, cwd, (m) => this.log(`[mcp:${name}] ${m}`));
        else throw new Error('needs "url" or "command"');

        await client.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: CLIENT_INFO
        });
        await client.notify('notifications/initialized', {});

        const list = [];
        let cursor;
        do {
          const r = await client.request('tools/list', cursor ? { cursor } : {});
          list.push(...(r.tools || []));
          cursor = r.nextCursor;
        } while (cursor);

        this.clients.push(client);
        for (const t of list) this.tools.push(this._wrap(name, client, t));
        this.servers.push({ name, ok: true, tools: list.length });
        this.log(`MCP "${name}": ${list.length} tools loaded`);
      } catch (err) {
        if (client) client.close();
        this.servers.push({ name, ok: false, error: err.message });
        this.log(`MCP "${name}" failed: ${err.message}`);
      }
    }
  }

  _wrap(server, client, t) {
    const used = new Set(this.tools.map((x) => x.name));
    const base = `${server}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    let fname = base;
    for (let n = 2; used.has(fname); n++) fname = `${base}_${n}`;

    return {
      name: fname,
      description: `[MCP ${server}] ${t.description || t.name}`,
      parameters: t.inputSchema || { type: 'object', properties: {} },
      readOnly: t.annotations?.readOnlyHint === true,
      describe: (args) => ({
        title: `MCP ${server}: ${t.name}`,
        detail: JSON.stringify(args, null, 2).slice(0, 1500)
      }),
      run: async (args) => {
        const r = await client.request('tools/call', { name: t.name, arguments: args || {} });
        const text = (r.content || []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
        if (r.isError) throw new Error(text || 'MCP tool error');
        return text || '(no output)';
      }
    };
  }

  summary() {
    if (!this.servers.length) return 'No MCP servers configured';
    return this.servers.map((s) => (s.ok ? `${s.name}: ${s.tools} tools` : `${s.name}: failed`)).join(' | ');
  }
}

module.exports = { McpManager };
