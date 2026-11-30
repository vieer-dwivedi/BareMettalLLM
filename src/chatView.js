const vscode = require('vscode');
const { callLlm } = require('./llm');
const ctx = require('./context');
const { getBuiltinTools, toOpenAiDef, workspaceTree } = require('./tools');

const RULES = `You are a coding assistant in VS Code with tools to read, list, create and edit files, run shell commands, and save notes with "remember".
RULES:
1. To create/write/generate a file, call create_file with the COMPLETE content. Never use empty content or paste the code in chat instead.
2. To change a file: read_file first, then edit_file (or create_file with overwrite=true).
3. Only claim an action after a tool result confirms it. On a tool error, fix the arguments and retry.
4. Use short relative paths (e.g. "src/app.py").
5. Save lasting user preferences or project facts with remember (one short sentence).
6. When done, reply in 1-2 sentences naming the file. Do not repeat the file in chat.
7. Use the project info below; do not ask for what is already there.`;

// Keep the prompt small: small models on CPU process only ~30 tokens/s.
const MAX_MSG_CHARS = 1500;
const MAX_MEMORY_CHARS = 1200;
const clipMsg = (s) => {
  s = String(s ?? '');
  return s.length > MAX_MSG_CHARS ? s.slice(0, MAX_MSG_CHARS) + '\n...(truncated)' : s;
};

// "create a python file ...", "write list.py", "update the script ..." -> the model must use tools.
const CHANGE_INTENT =
  /\b(create|make|write|generate|save|build|add|edit|update|modify|fix|change|rename)\b[^\n]{0,80}\b(file|script|module|program|\w+\.(py|js|ts|jsx|tsx|md|json|html|css|txt|yaml|yml|sh|java|c|cpp|go|rs))\b/i;
const QUESTION = /^\s*(how|what|why|when|where|explain|describe|tell me)\b/i;
// "remember that I use tabs", "from now on use type hints", "always ..." -> saved to project memory by code, not by the model.
const MEMORY_CUE = /^\s*(please\s+)?(remember|note that|keep in mind|from now on|always|never)\b/i;
const MEMORY_PREFIX = /^\s*(please\s+)?(remember( that)?|note that|keep in mind( that)?)\s*[:,-]?\s*/i;
// The model says it changed a file.
const CLAIM = /\b(created|updated|wrote|written|modified|edited|saved|added|renamed|deleted)\b[^.\n]{0,100}(\.\w{1,5}\b|\bfile\b)/i;

const NUDGE =
  'Nothing has been written to disk yet. Do not just show code in chat. Call the create_file tool (or read_file then edit_file) now, with the COMPLETE file content.';

class ChatViewProvider {
  constructor(extensionUri, mcp, output) {
    this.extensionUri = extensionUri;
    this.mcp = mcp;
    this.output = output;
    this.view = null;
    this.busy = false;
    this.stopRequested = false;
    this.approvalId = 0;
    this.pending = new Map();
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')]
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
  }

  post(msg) {
    this.view?.webview.postMessage(msg);
  }

  async onMessage(m) {
    switch (m.type) {
      case 'ready':
        await this.sendHistory();
        this.sendInfo();
        break;
      case 'send':
        if (m.text && m.text.trim()) await this.handle(m.text.trim());
        break;
      case 'approve': {
        const resolve = this.pending.get(m.id);
        if (resolve) {
          this.pending.delete(m.id);
          resolve(!!m.ok);
        }
        break;
      }
      case 'stop':
        this.stopRequested = true;
        for (const r of this.pending.values()) r(false);
        this.pending.clear();
        break;
    }
  }

  sendInfo() {
    const builtin = getBuiltinTools().length;
    this.post({ type: 'info', text: `${builtin} built-in tools | ${this.mcp.summary()}` });
  }

  async sendHistory() {
    let messages = [];
    try {
      messages = (await ctx.loadState()).messages;
    } catch {
      /* no folder open */
    }
    this.post({ type: 'history', messages });
  }

  async reset() {
    await this.sendHistory();
  }

  requestApproval(tool, args) {
    const id = String(++this.approvalId);
    const d = tool.describe(args);
    this.post({ type: 'approval', id, title: d.title, detail: d.detail });
    return new Promise((resolve) => this.pending.set(id, resolve));
  }

  /** Runs one tool call. Returns { text, ok, readOnly, summary } */
  async runTool(tools, call) {
    const name = call.function?.name;
    const id = call.id || `call_${Math.random().toString(36).slice(2)}`;
    const tool = tools.find((t) => t.name === name);
    if (!tool) return { text: `Error: unknown tool "${name}"`, ok: false, readOnly: true, summary: name };

    let args = call.function?.arguments ?? {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args || '{}');
      } catch {
        return { text: 'Error: tool arguments were not valid JSON', ok: false, readOnly: true, summary: name };
      }
    }

    let summary = name;
    try {
      summary = tool.describe(args).title;
    } catch {
      /* keep name */
    }
    const argText = JSON.stringify(args);
    const base = { id, name, args: argText.slice(0, 300) };
    this.post({ type: 'tool', ...base, status: 'running' });

    try {
      const auto = vscode.workspace.getConfiguration('internalLlm').get('autoApprove', false);
      if (!tool.readOnly && !auto) {
        const ok = await this.requestApproval(tool, args);
        if (!ok) {
          this.post({ type: 'tool', ...base, status: 'denied' });
          return { text: 'The user denied this action.', ok: false, readOnly: tool.readOnly, summary };
        }
      }
      const out = String(await tool.run(args));
      this.post({ type: 'tool', ...base, status: 'done', result: out.slice(0, 1500) });
      return { text: out.slice(0, 20000), ok: true, readOnly: tool.readOnly, summary };
    } catch (err) {
      this.post({ type: 'tool', ...base, status: 'error', result: err.message });
      return { text: `Error: ${err.message}`, ok: false, readOnly: tool.readOnly, summary };
    }
  }

  async buildSystem(state, windowMsgs) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    const folderName = root.split(/[\\/]/).filter(Boolean).pop() || 'workspace';
    let tree = '';
    let memory = '';
    try {
      tree = await workspaceTree(40);
    } catch {
      /* ignore */
    }
    try {
      memory = await ctx.loadMemory();
      // Keep the newest notes if memory is long.
      if (memory.length > MAX_MEMORY_CHARS) memory = memory.slice(-MAX_MEMORY_CHARS).replace(/^[^\n]*\n/, '');
    } catch {
      /* ignore */
    }
    const recent = windowMsgs.flatMap((m) => m.actions || []).slice(-8);
    return [
      RULES,
      `Workspace folder: ${folderName} (all paths are relative to it)`,
      tree && `Project files:\n${tree}`,
      memory && `Project memory (saved notes):\n${memory}`,
      state.summary && `Summary of earlier conversation:\n${state.summary}`,
      recent.length && `Actions you took earlier in this conversation:\n- ${recent.join('\n- ')}`
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /** Fold old messages into a short rolling summary so context is not lost. */
  async maybeSummarize(state, maxHistory) {
    const unsummarized = state.messages.length - state.summarizedCount;
    if (unsummarized <= maxHistory + 10) return;
    const upto = state.messages.length - maxHistory;
    const chunk = state.messages
      .slice(state.summarizedCount, upto)
      .map((m) => `${m.role}: ${m.content}${m.actions?.length ? ` [actions: ${m.actions.join('; ')}]` : ''}`)
      .join('\n')
      .slice(0, 12000);
    try {
      this.post({ type: 'note', text: 'Summarizing older history...' });
      const r = await callLlm(
        [
          {
            role: 'user',
            content:
              'Update the running summary of a coding chat. Keep key facts, decisions, file names, user preferences and unfinished tasks. Max 200 words. Reply with the summary only.\n\n' +
              `Previous summary:\n${state.summary || '(none)'}\n\nNew messages:\n${chunk}`
          }
        ],
        [],
        ''
      );
      if (r.content && r.content.trim()) {
        state.summary = r.content.trim();
        state.summarizedCount = upto;
        await ctx.saveState(state);
      }
    } catch (err) {
      this.output.appendLine('Summary failed: ' + err.message);
    }
  }

  async handle(text) {
    if (this.busy) return;
    this.busy = true;
    this.stopRequested = false;
    this.post({ type: 'busy', value: true });

    try {
      const cfg = vscode.workspace.getConfiguration('internalLlm');
      const maxHistory = cfg.get('maxHistoryMessages', 20);
      const maxSteps = cfg.get('maxToolSteps', 15);

      const state = await ctx.loadState();

      // Explicit memory requests are handled by code: fast and reliable even with small models.
      if (text.length <= 300 && MEMORY_CUE.test(text) && !text.trim().endsWith('?') && !CHANGE_INTENT.test(text)) {
        const note = text.replace(MEMORY_PREFIX, '').trim() || text;
        await ctx.appendMemory(note);
        const reply = `Saved to project memory: "${note}"`;
        this.post({ type: 'assistant', text: reply });
        const ts0 = new Date().toISOString();
        state.messages.push(
          { role: 'user', content: text, ts: ts0 },
          { role: 'assistant', content: reply, actions: ['Remember: ' + note.slice(0, 120)], ts: ts0 }
        );
        await ctx.saveState(state);
        return;
      }
      const windowMsgs = state.messages.slice(state.summarizedCount).slice(-maxHistory);
      const convo = [...windowMsgs.map((m) => ({ role: m.role, content: clipMsg(m.content) })), { role: 'user', content: text }];

      const tools = [...getBuiltinTools(), ...this.mcp.tools];
      const defs = tools.map(toOpenAiDef);
      const system = await this.buildSystem(state, windowMsgs);

      const actions = [];
      let wrote = false;
      let nudges = 0;
      let final = '';
      let finished = false;

      for (let step = 0; step < maxSteps; step++) {
        if (this.stopRequested) {
          final = '(stopped)';
          finished = true;
          break;
        }
        const msg = await callLlm(convo, defs, system);

        if (msg.tool_calls && msg.tool_calls.length) {
          convo.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls });
          if (msg.content) this.post({ type: 'assistant', text: msg.content });
          for (const call of msg.tool_calls) {
            const r = await this.runTool(tools, call);
            if (r.ok && !r.readOnly) {
              wrote = true;
              actions.push(r.summary);
            }
            convo.push({ role: 'tool', tool_call_id: call.id || call.function?.name, content: r.text });
          }
          continue;
        }

        const content = msg.content || '';
        // The model answered with text only, but the user asked for a file change: make it use the tools.
        if (!wrote && nudges < 2 && !this.stopRequested && CHANGE_INTENT.test(text) && !QUESTION.test(text)) {
          nudges++;
          this.post({ type: 'note', text: 'Model did not write the file. Asking it to use the tools...' });
          convo.push({ role: 'assistant', content });
          convo.push({ role: 'user', content: NUDGE });
          continue;
        }
        final = content || '(no response)';
        finished = true;
        break;
      }
      if (!finished) final = `Stopped after ${maxSteps} tool steps. Send another message to continue.`;
      // Honesty guard: small models sometimes claim edits they never made.
      if (!wrote && CLAIM.test(final)) {
        final += '\n\nNote: no file was actually changed in this turn.';
      }

      this.post({ type: 'assistant', text: final });

      const ts = new Date().toISOString();
      state.messages.push({ role: 'user', content: text, ts }, { role: 'assistant', content: final, actions, ts });
      await ctx.saveState(state);
      await this.maybeSummarize(state, maxHistory);
    } catch (err) {
      this.output.appendLine(`ERROR: ${err.message}`);
      this.post({ type: 'error', text: err.message });
    } finally {
      this.busy = false;
      this.post({ type: 'busy', value: false });
    }
  }

  html(webview) {
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'chat.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'chat.js'));
    const nonce = Array.from({ length: 24 }, () => Math.random().toString(36)[2]).join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${css}" rel="stylesheet">
</head>
<body>
  <div id="info"></div>
  <div id="chat"></div>
  <div id="bar">
    <textarea id="input" rows="3" placeholder="Ask the internal LLM...  (Enter = send, Shift+Enter = new line)"></textarea>
    <div class="row">
      <button id="send">Send</button>
      <button id="stop" class="secondary" hidden>Stop</button>
    </div>
  </div>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

module.exports = { ChatViewProvider };
