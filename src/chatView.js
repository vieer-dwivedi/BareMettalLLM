const vscode = require('vscode');
const { callLlm, listModels } = require('./llm');
const ctx = require('./context');
const compress = require('./compress');
const path = require('path');
const { recoverWrite, codeBlocks } = require('./recover');
const { getBuiltinTools, toOpenAiDef, workspaceTree } = require('./tools');

const RULES = `You are a coding assistant in VS Code with tools to read, list, create and edit files, run shell commands, and save notes with "remember".
RULES:
1. To create/write/generate a file, call create_file with the COMPLETE content. Never use empty content or paste the code in chat instead.
2. To change a file: read_file first, then edit_file (or create_file with overwrite=true).
3. Only claim an action after a tool result confirms it. On a tool error, fix the arguments and retry.
4. Use short relative paths (e.g. "src/app.py").
5. Save lasting user preferences or project facts with remember (one short sentence).
6. When done, reply in 1-2 sentences naming the file. Do not repeat the file in chat.
7. Use the project info below; do not ask for what is already there.
8. Talk while you work: before each tool call, say in one short sentence what you are about to do, and call the tool in that same reply. Never write a tool call as JSON or text in chat, and never end a reply with "next I will..." without calling the tool.
9. Use run_command for shell steps (making folders, creating a virtual environment, installing packages, running code). create_file is only for files with real content.`;

// "create a python file ...", "write list.py", "update the script ..." -> the model must use tools.
const CHANGE_INTENT =
  /\b(create|make|write|generate|save|build|add|edit|update|modify|fix|change|rename)\b[^\n]{0,80}\b(file|script|module|program|\w+\.(py|js|ts|jsx|tsx|md|json|html|css|txt|yaml|yml|sh|java|c|cpp|go|rs))\b/i;
const QUESTION = /^\s*(how|what|why|when|where|explain|describe|tell me)\b/i;
// "remember that I use tabs", "from now on use type hints", "always ..." -> saved to project memory by code, not by the model.
const MEMORY_CUE = /^\s*(please\s+)?(remember|note that|keep in mind|from now on|always|never)\b/i;
const MEMORY_PREFIX = /^\s*(please\s+)?(remember( that)?|note that|keep in mind( that)?)\s*[:,-]?\s*/i;
// The model says it changed a file.
const CLAIM = /\b(created|updated|wrote|written|modified|edited|saved|added|renamed|deleted)\b[^.\n]{0,100}(\.\w{1,5}\b|\bfile\b)/i;

// "save it as app.py" can refer to code from the previous reply.
const SAVE_PREVIOUS = /^\s*(please\s+)?(save|write|put)\b[^\n]{0,30}\b(it|this|that|the code)\b/i;

// "continue", "go on" -> carry on with the plan from the last reply.
const CONTINUE_CUE = /^\s*(please\s+)?(continue|go on|keep going|carry on|proceed|next)\s*[.!]*\s*$/i;
const CONTINUE_ASK = 'Continue with the plan from your last reply. Carry out the next step now by calling a tool.';
// The reply says what it will do next ("Next, let's create the venv") instead of doing it.
const NEXT_STEP =
  /\b(let'?s|let me|i'?ll|i will|i am going to|i'm going to|we'?ll|we will|next)\b[^.!?\n]{0,100}\b(?:creat|mak|install|run|add|writ|set ?up|updat|edit|build|activat|generat|initiali[sz]|configur|sav|open|start)\w*/i;
// ...but offers and questions to the user are not announcements.
const OFFER = /let me know|feel free|if you (?:want|need|would like|prefer)|would you like|do you want|shall i/i;
const NUDGE =
  'Continue now: carry out the next step you just described by calling the tool. Do not describe it again. Use run_command for shell steps (folders, virtual environments, installs) and create_file only for files with real content.';
const MAX_NUDGES = 3;

function announcesNextStep(content) {
  const text = String(content || '').trim();
  if (!text || text.endsWith('?') || OFFER.test(text)) return false;
  return NEXT_STEP.test(text);
}

// Pause before each step (ms), so a person can follow along and press Stop before the next action.
const PACE_PAUSE = { instant: 0, smooth: 250, human: 1200, slow: 2500 };
const isPace = (value) => Object.prototype.hasOwnProperty.call(PACE_PAUSE, value);

const WRITE_TOOLS = new Set(['create_file', 'edit_file']);
// Files here can make the editor or git run commands, so they are never written without asking.
const PROTECTED_DIRS = new Set(['.git', '.vscode', '.llm-context']);

function needsApproval(tool, args) {
  const cfg = vscode.workspace.getConfiguration('internalLlm');
  if (cfg.get('autoApprove', false) || tool.readOnly) return false;
  if (cfg.get('approvalMode', 'manual') !== 'autoWrite' || !WRITE_TOOLS.has(tool.name)) return true;
  const parts = path.normalize(String(args.path || '')).split(/[\\/]/);
  return parts.some((part) => PROTECTED_DIRS.has(part.toLowerCase()));
}

// Streamed tokens are grouped so the webview is not flooded with one message per token.
const FLUSH_MS = 40;

/** Resolve/reject with the promise, but give up immediately if the user presses Stop. */
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error('Stopped'), { name: 'AbortError' }));
    if (signal?.aborted) {
      promise.catch(() => {});
      return stop();
    }
    signal?.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal?.removeEventListener('abort', stop));
  });
}

/** Sleep that ends at once with an AbortError when the user presses Stop. */
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const stopped = () => Object.assign(new Error('Stopped'), { name: 'AbortError' });
    if (signal?.aborted) return reject(stopped());
    const onAbort = () => {
      clearTimeout(timer);
      reject(stopped());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Tool arguments cut off mid-stream would make the next request invalid: replace them in history. */
function safeToolCalls(calls) {
  return calls.map((c) => {
    try {
      JSON.parse(c.function.arguments || '{}');
      return c;
    } catch {
      return { ...c, function: { ...c.function, arguments: '{}' } };
    }
  });
}

/**
 * Keys that identify a repeated tool call: the exact call, and for create_file also the target,
 * so a model cannot keep rewriting the same file.
 */
function repeatKeys(call) {
  const name = call.function?.name;
  const keys = [`${name}:${call.function?.arguments}`];
  if (name === 'create_file') {
    try {
      keys.push(`file:${path.normalize(JSON.parse(call.function.arguments).path).replace(/^[\\/]/, '')}`);
    } catch {
      /* invalid arguments are reported by runTool */
    }
  }
  return keys;
}

class ChatViewProvider {
  constructor(extensionUri, mcp, output) {
    this.extensionUri = extensionUri;
    this.mcp = mcp;
    this.output = output;
    this.view = null;
    this.busy = false;
    this.controller = null;
    this.current = null; // promise of the running turn
    this.turnLog = null; // what the running turn has shown, to restore a re-created webview
    this.userText = '';
    this.summaryJob = null;
    this.approvalId = 0;
    this.streamId = 0;
    this.pending = new Map();
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')]
    };
    view.webview.onDidReceiveMessage((m) =>
      this.onMessage(m).catch((err) => {
        this.output.appendLine(`ERROR: ${err.message}`);
        this.post({ type: 'error', text: err.message });
      })
    );
    view.onDidDispose?.(() => {
      if (this.view === view) this.view = null;
    });
    view.webview.html = this.html(view.webview);
  }

  post(msg) {
    this.record(msg);
    // The view can be closed while a turn is still running.
    try {
      this.view?.webview.postMessage(msg)?.then?.(undefined, () => {});
    } catch {
      this.view = null;
    }
  }

  record(msg) {
    const log = this.turnLog;
    if (!log) return;
    const find = (type) => log.findIndex((x) => x.type === type && x.id === msg.id);
    switch (msg.type) {
      case 'stream_start':
        log.push({ type: 'stream', id: msg.id, text: '', ended: false });
        break;
      case 'delta':
      case 'stream_end':
      case 'stream_discard': {
        const i = find('stream');
        if (i < 0) break;
        if (msg.type === 'delta') log[i].text += msg.text;
        else if (msg.type === 'stream_discard') log.splice(i, 1);
        else {
          log[i].ended = true;
          if (msg.text !== undefined) log[i].text = msg.text;
        }
        break;
      }
      case 'tool': {
        const i = find('tool');
        if (i < 0) log.push(msg);
        else log[i] = msg;
        break;
      }
      case 'approval':
      case 'assistant':
      case 'note':
      case 'error':
        log.push(msg);
        break;
    }
  }

  async onMessage(m) {
    switch (m.type) {
      case 'ready':
        await this.sendHistory();
        this.sendInfo();
        this.sendApprovalMode();
        this.sendPace();
        await this.sendModels();
        break;
      case 'setPace':
        await this.setPace(m.value);
        break;
      case 'setApprovalMode':
        await this.setApprovalMode(m.value);
        break;
      case 'refreshModels':
        await this.sendModels();
        break;
      case 'setModel':
        await this.setModel(m.model);
        break;
      case 'new':
        await vscode.commands.executeCommand('internalLlm.newChat');
        break;
      case 'send':
        if (m.text && m.text.trim()) await this.handle(m.text.trim());
        break;
      case 'approve': {
        const resolve = this.pending.get(m.id);
        if (resolve) {
          this.pending.delete(m.id);
          if (this.turnLog) this.turnLog = this.turnLog.filter((x) => !(x.type === 'approval' && x.id === m.id));
          resolve(!!m.ok);
        }
        break;
      }
      case 'stop':
        this.stop();
        break;
    }
  }

  stop() {
    this.controller?.abort();
    for (const r of this.pending.values()) r(false);
    this.pending.clear();
  }

  /** Fill the model dropdown. If the server is unreachable, keep showing the configured model. */
  async sendModels() {
    let models = [];
    let error = '';
    try {
      models = await listModels();
    } catch (err) {
      error = err.message;
    }
    // Read the setting after the request, so a choice made meanwhile is not undone.
    const selected = vscode.workspace.getConfiguration('internalLlm').get('model') || '';
    this.post({ type: 'models', models, selected, error });
  }

  async setModel(model) {
    if (typeof model !== 'string' || !model) return;
    const cfg = vscode.workspace.getConfiguration('internalLlm');
    // A workspace setting would override the user setting, so update the one in effect.
    const target =
      cfg.inspect('model')?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    try {
      await cfg.update('model', model, target);
    } catch (err) {
      await this.sendModels();
      throw err;
    }
  }

  sendApprovalMode() {
    const cfg = vscode.workspace.getConfiguration('internalLlm');
    const value = cfg.get('autoApprove', false) ? 'all' : cfg.get('approvalMode', 'manual');
    this.post({ type: 'approvalMode', value });
  }

  async setApprovalMode(value) {
    if (value !== 'manual' && value !== 'autoWrite') return;
    const cfg = vscode.workspace.getConfiguration('internalLlm');
    try {
      await cfg.update('approvalMode', value, vscode.ConfigurationTarget.Global);
      // The older "approve everything" switch would override the choice.
      if (cfg.get('autoApprove', false)) {
        const inWorkspace = cfg.inspect('autoApprove')?.workspaceValue !== undefined;
        await cfg.update(
          'autoApprove',
          false,
          inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global
        );
      }
    } finally {
      this.sendApprovalMode();
    }
  }

  sendPace() {
    const value = vscode.workspace.getConfiguration('internalLlm').get('pace', 'smooth');
    this.post({ type: 'pace', value: isPace(value) ? value : 'smooth' });
  }

  async setPace(value) {
    if (!isPace(value)) return;
    try {
      await vscode.workspace.getConfiguration('internalLlm').update('pace', value, vscode.ConfigurationTarget.Global);
    } finally {
      this.sendPace();
    }
  }

  /** A short pause between agent steps. The length follows the "pace" setting. */
  pause(signal) {
    const pace = vscode.workspace.getConfiguration('internalLlm').get('pace', 'smooth');
    const ms = isPace(pace) ? PACE_PAUSE[pace] : 0;
    return ms ? wait(ms, signal) : Promise.resolve();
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
    // Everything below is synchronous, so no streamed text can slip in between.
    const log = this.turnLog;
    this.turnLog = null; // do not record the replay itself
    this.post({ type: 'history', messages });
    if (log) {
      this.post({ type: 'user', text: this.userText });
      for (const m of log) {
        if (m.type !== 'stream') {
          this.post(m);
          continue;
        }
        this.post({ type: 'stream_start', id: m.id });
        this.post({ type: 'delta', id: m.id, text: m.text });
        if (m.ended) this.post({ type: 'stream_end', id: m.id, text: m.text });
      }
    }
    this.turnLog = log;
    this.post({ type: 'busy', value: this.busy });
  }

  /** Stop the running turn and wait until it has finished saving. */
  async abortAndWait() {
    this.stop();
    await this.current;
    await this.cancelSummary();
  }

  async reset() {
    await this.abortAndWait();
    await this.sendHistory();
  }

  requestApproval(tool, args) {
    if (this.controller?.signal.aborted) return Promise.resolve(false);
    const id = String(++this.approvalId);
    const d = tool.describe(args);
    this.post({ type: 'approval', id, title: d.title, detail: d.detail });
    return new Promise((resolve) => this.pending.set(id, resolve));
  }

  /** Runs one tool call. Returns { text, ok, readOnly, summary } */
  async runTool(tools, call, { forceApproval = false } = {}) {
    const name = call.function?.name;
    const id = call.id || `call_${Math.random().toString(36).slice(2)}`;
    const signal = this.controller?.signal;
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
      if (forceApproval || needsApproval(tool, args)) {
        const ok = await this.requestApproval(tool, args);
        if (!ok || signal?.aborted) {
          this.post({ type: 'tool', ...base, status: signal?.aborted ? 'stopped' : 'denied' });
          return { text: 'The user denied this action.', ok: false, readOnly: tool.readOnly, summary };
        }
      }
      if (signal?.aborted) throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
      const out = String(await abortable(Promise.resolve(tool.run(args, { signal })), signal));
      this.post({ type: 'tool', ...base, status: 'done', result: out.slice(0, 1500) });
      return { text: out.slice(0, 20000), ok: true, readOnly: tool.readOnly, summary };
    } catch (err) {
      this.post({ type: 'tool', ...base, status: err.name === 'AbortError' ? 'stopped' : 'error', result: err.message });
      return { text: `Error: ${err.message}`, ok: false, readOnly: tool.readOnly, summary };
    }
  }

  /** Write code taken from a reply. Replacing an existing file always asks, even in auto mode. */
  async saveRecovered(tools, { path: file, content }) {
    let exists = false;
    try {
      const root = vscode.workspace.workspaceFolders[0].uri;
      await vscode.workspace.fs.stat(vscode.Uri.joinPath(root, file));
      exists = true;
    } catch {
      /* new file */
    }
    const call = {
      id: `recovered_${Date.now()}`,
      function: { name: 'create_file', arguments: JSON.stringify({ path: file, content, overwrite: exists }) }
    };
    return this.runTool(tools, call, { forceApproval: exists });
  }

  /** Project facts for the prompt. compress.buildContext decides how much of each is sent. */
  async projectInfo() {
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
    } catch {
      /* ignore */
    }
    return { folder: `Workspace folder: ${folderName} (all paths are relative to it)`, tree, memory };
  }

  /** Fold turns that left the recent window into the summary. Runs after the reply, without blocking input. */
  startSummary(state, windowStart, contextWindow) {
    if (windowStart - state.summarizedCount < 4) return;
    const controller = new AbortController();
    const promise = this.summarize(state, windowStart, contextWindow, controller.signal).catch((err) => {
      if (err.name !== 'AbortError') this.output.appendLine('Summary failed: ' + err.message);
    });
    this.summaryJob = { controller, promise };
  }

  async cancelSummary() {
    const job = this.summaryJob;
    this.summaryJob = null;
    job?.controller.abort();
    await job?.promise;
  }

  async summarize(state, windowStart, contextWindow, signal) {
    // Take only as many messages as fit in one request; the rest is handled next time.
    const room = Math.floor(compress.limits(contextWindow).input * 0.6);
    let chunk = '';
    let upto = state.summarizedCount;
    while (upto < windowStart) {
      const m = state.messages[upto];
      const did = m.actions?.length ? ` [actions: ${m.actions.join('; ')}]` : '';
      const line = `${m.role}: ${compress.headTail(compress.stripCode(m.content), 150)}${did}\n`;
      if (chunk && compress.tokens(chunk + line) > room) break;
      chunk += line;
      upto++;
    }
    const r = await callLlm(
      [
        {
          role: 'user',
          content:
            'Update the running summary of a coding chat. Use these headings and short bullet points: Goal, Decisions, Files, Preferences, Open tasks. ' +
            'Keep exact file names and identifiers. Drop anything outdated. Max 180 words. Reply with the summary only.\n\n' +
            `Previous summary:\n${state.summary || '(none)'}\n\nNew messages:\n${chunk}`
        }
      ],
      [],
      '',
      { signal, maxTokens: 400 }
    );
    const summary = (r.content || '').trim();
    if (!summary || signal.aborted) return;
    const latest = await ctx.loadState();
    if (signal.aborted || latest.messages.length < upto) return;
    latest.summary = summary;
    latest.summarizedCount = upto;
    await ctx.saveState(latest);
  }

  /** One streamed LLM request. A chat bubble is opened as soon as visible text arrives. */
  async streamStep(convo, defs, system, signal, maxTokens, embeddedTools = true) {
    let id = null;
    let text = '';
    let queued = '';
    let timer = null;
    const flush = () => {
      clearTimeout(timer);
      timer = null;
      if (id && queued) this.post({ type: 'delta', id, text: queued });
      queued = '';
    };
    const discard = () => {
      flush();
      if (id) this.post({ type: 'stream_discard', id });
      id = null;
      text = '';
    };

    try {
      const msg = await callLlm(convo, defs, system, {
        signal,
        maxTokens,
        embeddedTools,
        onDelta: (piece) => {
          text += piece;
          if (!id) {
            if (!text.trim()) return;
            id = `s${++this.streamId}`;
            this.post({ type: 'stream_start', id });
            queued = text;
            flush();
            return;
          }
          queued += piece;
          if (!timer) timer = setTimeout(flush, FLUSH_MS);
        },
        onRetry: (reason) => {
          discard();
          this.post({ type: 'note', text: reason });
        }
      });
      flush();
      return { msg, streamId: id, discard };
    } catch (err) {
      // Keep what was already received on screen.
      flush();
      if (id) this.post({ type: 'stream_end', id });
      err.partial = text;
      throw err;
    }
  }

  handle(text) {
    if (this.busy) return Promise.resolve();
    this.busy = true;
    this.controller = new AbortController();
    this.userText = text;
    this.turnLog = [];
    this.current = this.runTurn(text, this.controller.signal);
    return this.current;
  }

  async runTurn(text, signal) {
    this.post({ type: 'busy', value: true });
    let state = null;
    let saved = false;
    const actions = [];

    const save = async (reply) => {
      const ts = new Date().toISOString();
      state.messages.push({ role: 'user', content: text, ts }, { role: 'assistant', content: reply, actions, ts });
      saved = true;
      await ctx.saveState(state);
      this.turnLog = null; // the turn is now part of the saved history
    };

    try {
      // A background summary would compete for the model and the context file.
      await this.cancelSummary();
      const cfg = vscode.workspace.getConfiguration('internalLlm');
      const maxHistory = cfg.get('maxHistoryMessages', 20);
      const maxSteps = cfg.get('maxToolSteps', 15);
      const autoContinue = cfg.get('autoContinue', true);
      // A tool call written inside a reply is run, except when the person is only asking a question.
      const embeddedTools = !QUESTION.test(text);
      // "continue" alone means: go on with the plan from the last reply.
      const askText = CONTINUE_CUE.test(text) ? CONTINUE_ASK : text;

      state = await ctx.loadState();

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
        this.turnLog = null;
        return;
      }
      const tools = [...getBuiltinTools(), ...this.mcp.tools];
      const defs = tools.map(toOpenAiDef);
      const contextWindow = cfg.get('contextWindow', 4096);
      // Sent with every request: the configured system prompt and the tool definitions.
      const fixedTokens = compress.tokens(cfg.get('systemPrompt')) + compress.tokens(JSON.stringify(defs));
      const context = compress.buildContext({
        text: askText,
        state,
        ...(await this.projectInfo()),
        rules: RULES,
        fixedTokens,
        contextWindow,
        maxHistory
      });
      const { system, history } = context;
      const convo = [...history, { role: 'user', content: context.userContent }];
      const messageBudget = context.inputBudget - fixedTokens - compress.tokens(system);
      if (compress.tokens(context.userContent) > messageBudget) {
        this.post({
          type: 'note',
          text: 'This request is close to or over the context limit. Shorten it, use fewer MCP tools, or raise the server context size.'
        });
      }

      let wrote = false;
      let toolRuns = 0;
      let nudges = 0;
      const narration = []; // what the assistant said along the way, kept for the saved history
      let repeats = 0;
      const succeeded = new Set(); // writes that worked in this turn
      const failures = new Map();
      let final = '';
      let finalStream = null;
      let posted = false; // the final reply is already on screen
      let finished = false;

      for (let step = 0; step < maxSteps; step++) {
        if (signal.aborted) {
          final = '(stopped)';
          finished = true;
          break;
        }
        const sending = compress.fitConvo(convo, history.length, messageBudget);
        const promptTokens = fixedTokens + compress.tokens(system) + compress.totalTokens(sending);
        const size = (n) => (n / 1000).toFixed(1) + 'k';
        this.post({
          type: 'context',
          text: `Context ~${size(promptTokens)} of ${size(compress.limits(contextWindow).window)} tokens | ${context.stats.recent} recent | ${context.stats.recalled} recalled`
        });
        const { msg, streamId, discard } = await this.streamStep(
          sending,
          defs,
          system,
          signal,
          compress.replyTokens(contextWindow, promptTokens),
          embeddedTools
        );

        if (msg.tool_calls && msg.tool_calls.length) {
          convo.push({ role: 'assistant', content: msg.content ?? null, tool_calls: safeToolCalls(msg.tool_calls) });
          const spoken = (msg.content || '').trim();
          if (spoken) narration.push(spoken);
          if (streamId) {
            // A tool call written as text is cut out of the bubble: only what the model said stays.
            if (spoken) this.post({ type: 'stream_end', id: streamId, text: spoken });
            else this.post({ type: 'stream_discard', id: streamId });
          }
          for (const call of msg.tool_calls) {
            if (signal.aborted) break;
            const keys = repeatKeys(call);
            if (keys.some((k) => succeeded.has(k)) || failures.get(keys[0]) >= 2) {
              repeats++;
              convo.push({
                role: 'tool',
                tool_call_id: call.id,
                content: 'Not run: this was already tried in this turn. Do not repeat it. Reply with a short summary.'
              });
              continue;
            }
            await this.pause(signal);
            const r = await this.runTool(tools, call);
            toolRuns++;
            if (r.ok && !r.readOnly) {
              wrote = true;
              actions.push(r.summary);
              keys.forEach((k) => succeeded.add(k));
            } else if (!r.ok) {
              failures.set(keys[0], (failures.get(keys[0]) || 0) + 1);
            }
            convo.push({ role: 'tool', tool_call_id: call.id, content: r.text });
          }
          // The model keeps asking for the same thing: end the turn instead of looping.
          if (repeats >= 2) {
            final = actions.length ? `Done: ${actions.join('; ')}` : 'Stopped: the model kept repeating the same failing action.';
            finished = true;
            break;
          }
          continue;
        }

        const content = msg.content || '';

        // The reply says what it will do next but did not do it: go on instead of stopping.
        const workTurn =
          CONTINUE_CUE.test(text) || (!QUESTION.test(text) && (toolRuns > 0 || CHANGE_INTENT.test(text)));
        if (
          autoContinue &&
          workTurn &&
          nudges < MAX_NUDGES &&
          step < maxSteps - 1 &&
          msg.finish_reason !== 'length' &&
          !codeBlocks(content).length &&
          announcesNextStep(content)
        ) {
          nudges++;
          narration.push(content.trim());
          if (streamId) this.post({ type: 'stream_end', id: streamId, text: content });
          else this.post({ type: 'assistant', text: content });
          convo.push({ role: 'assistant', content }, { role: 'user', content: NUDGE });
          this.post({ type: 'note', text: 'Continuing with the next step...' });
          await this.pause(signal);
          continue;
        }

        final = content || '(no response)';
        if (msg.finish_reason === 'length') final += '\n\n(Reply cut off at the length limit. Send "continue" for more.)';
        finalStream = streamId;
        finished = true;

        // The model showed code instead of calling a tool: keep the reply and save that code.
        if (!wrote && msg.finish_reason !== 'length' && CHANGE_INTENT.test(text) && !QUESTION.test(text)) {
          let found = recoverWrite(text, content);
          if (!found && !codeBlocks(content).length && SAVE_PREVIOUS.test(text)) {
            const previous = [...state.messages].reverse().find((m) => m.role === 'assistant');
            found = recoverWrite(text, previous?.content);
          }
          if (found) {
            if (streamId) this.post({ type: 'stream_end', id: streamId });
            else this.post({ type: 'assistant', text: final });
            const outcome = await this.saveRecovered(tools, found);
            if (outcome.ok) {
              wrote = true;
              actions.push(outcome.summary);
            }
            const note = outcome.ok ? `Saved the code above to ${found.path}.` : `${found.path} was not saved.`;
            this.post({ type: 'note', text: note });
            final += `\n\n(${note})`;
            posted = true;
          } else if (codeBlocks(content).length) {
            this.post({ type: 'note', text: 'The code is not saved yet. To save it, send: save it as <file name>' });
          }
        }
        break;
      }
      if (!finished) final = `Stopped after ${maxSteps} tool steps. Send another message to continue.`;
      // Honesty guard: small models sometimes claim edits they never made.
      if (!wrote && CLAIM.test(final)) {
        final += '\n\nNote: no file was actually changed in this turn.';
      }

      if (!posted) {
        if (finalStream) this.post({ type: 'stream_end', id: finalStream, text: final });
        else this.post({ type: 'assistant', text: final });
      }

      await save(narration.length ? [...narration, final].join('\n\n') : final);
      this.startSummary(state, context.windowStart, contextWindow);
    } catch (err) {
      const stopped = err.name === 'AbortError';
      if (stopped) {
        this.post({ type: 'note', text: 'Stopped.' });
      } else {
        this.output.appendLine(`ERROR: ${err.message}`);
        this.post({ type: 'error', text: err.message });
      }
      // Keep the question and any partial answer, so the next message has the context.
      if (state && !saved) {
        const reason = stopped ? '(stopped)' : '(reply interrupted by an error)';
        try {
          await save([err.partial?.trim(), reason].filter(Boolean).join('\n\n'));
        } catch (saveErr) {
          this.output.appendLine('Could not save context: ' + saveErr.message);
        }
      }
    } finally {
      this.busy = false;
      this.turnLog = null;
      this.controller = null;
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
  <div id="main">
    <div id="chat">
      <div id="empty">
        <div class="logo">AI</div>
        <div>Ask me about your project, or ask me to create and edit files.</div>
      </div>
      <div id="messages" role="log"></div>
      <div id="typing" hidden>
        <span class="dots"><i></i><i></i><i></i></span>
        <span id="typing-label" aria-live="polite"></span>
        <span id="typing-time"></span>
      </div>
    </div>
    <button id="jump" class="secondary" title="Jump to latest" hidden>&#8595; Latest</button>
  </div>
  <div id="bar">
    <textarea id="input" rows="2" placeholder="Ask the internal LLM...  (Enter = send, Shift+Enter = new line)"></textarea>
    <div class="row">
      <button id="new" class="secondary">New chat</button>
      <select id="approval" aria-label="Approval mode">
        <option value="manual">Manual</option>
        <option value="autoWrite">Auto-write</option>
      </select>
      <select id="pace" aria-label="Pace" title="Pace: how fast the assistant types and how long it pauses between steps">
        <option value="instant">Pace: Instant</option>
        <option value="smooth">Pace: Smooth</option>
        <option value="human">Pace: Human</option>
        <option value="slow">Pace: Slow</option>
      </select>
      <span class="spacer"></span>
      <select id="model" aria-label="Model" title="Model"></select>
      <button id="stop" class="secondary" hidden>Stop</button>
      <button id="send">Send</button>
    </div>
  </div>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

module.exports = { ChatViewProvider };
