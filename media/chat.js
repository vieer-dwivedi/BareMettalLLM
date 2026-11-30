(function () {
  const vscode = acquireVsCodeApi();
  const chat = document.getElementById('chat');
  const list = document.getElementById('messages');
  const empty = document.getElementById('empty');
  const typing = document.getElementById('typing');
  const typingLabel = document.getElementById('typing-label');
  const typingTime = document.getElementById('typing-time');
  const jumpBtn = document.getElementById('jump');
  const input = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const stopBtn = document.getElementById('stop');
  const newBtn = document.getElementById('new');
  const modelSelect = document.getElementById('model');
  const approvalSelect = document.getElementById('approval');
  const paceSelect = document.getElementById('pace');
  const info = document.getElementById('info');
  let infoText = '';

  const tools = new Map(); // tool call id -> card
  const streams = new Map(); // stream id -> { body, text, frame }
  let agentStack = null; // column of the current agent turn
  let busy = false;
  let stick = true; // follow new text unless the user scrolled up
  let animate = true;
  let clock = null;
  let since = 0;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // ---------- scrolling ----------

  const nearBottom = () => chat.scrollHeight - chat.scrollTop - chat.clientHeight < 40;

  function scroll() {
    if (stick) chat.scrollTop = chat.scrollHeight;
    jumpBtn.hidden = stick;
  }

  chat.addEventListener('scroll', () => {
    stick = nearBottom();
    jumpBtn.hidden = stick;
  });
  jumpBtn.onclick = () => {
    stick = true;
    scroll();
  };

  // ---------- text rendering (textContent only, no HTML injection) ----------

  function parseBlocks(text, streaming) {
    // While streaming, hide a half-received ``` fence.
    if (streaming) text = text.replace(/(^|\n)`{1,2}$/, '$1');
    const blocks = [];
    text.split('```').forEach((part, i) => {
      if (i % 2 === 1) {
        const nl = part.indexOf('\n');
        const code = nl >= 0 ? part.slice(nl + 1) : streaming ? '' : part;
        blocks.push({ kind: 'code', text: code.replace(/\n$/, '') });
      } else if (part.trim()) {
        blocks.push({ kind: 'txt', text: part.replace(/^\n+|\n+$/g, '') });
      }
    });
    return blocks;
  }

  // Updates only the blocks that changed, so streaming does not flicker or reset code scrolling.
  function renderText(body, text, streaming) {
    const blocks = parseBlocks(text, streaming);
    blocks.forEach((block, i) => {
      let node = body.children[i];
      if (!node || node.dataset.kind !== block.kind) {
        const fresh = el(block.kind === 'code' ? 'pre' : 'div', block.kind === 'txt' ? 'txt' : '');
        fresh.dataset.kind = block.kind;
        if (block.kind === 'code') fresh.appendChild(el('code'));
        if (node) body.replaceChild(fresh, node);
        else body.appendChild(fresh);
        node = fresh;
      }
      const target = block.kind === 'code' ? node.firstChild : node;
      if (target.textContent !== block.text) target.textContent = block.text;
    });
    while (body.children.length > blocks.length) body.removeChild(body.lastChild);
  }

  // ---------- message layout: user on the right, agent on the left ----------

  function append(parent, node) {
    if (animate) node.classList.add('enter');
    parent.appendChild(node);
    empty.hidden = true;
  }

  function addUser(text) {
    agentStack = null;
    tools.clear();
    const turn = el('div', 'turn user');
    const bubble = el('div', 'bubble');
    renderText(bubble, text);
    turn.appendChild(bubble);
    append(list, turn);
    scroll();
  }

  function agentColumn() {
    if (agentStack) return agentStack;
    const turn = el('div', 'turn agent');
    const stack = el('div', 'stack');
    stack.appendChild(el('div', 'who', 'Assistant'));
    turn.appendChild(el('div', 'avatar', 'AI'));
    turn.appendChild(stack);
    append(list, turn);
    agentStack = stack;
    return stack;
  }

  function addAgent(text, className) {
    const bubble = el('div', 'bubble' + (className ? ' ' + className : ''));
    renderText(bubble, text);
    append(agentColumn(), bubble);
    scroll();
    return bubble;
  }

  // ---------- streaming ----------

  // Pace: "instant" shows text as it arrives. The others type it out at a steady speed (characters per
  // second) and speed up a little when the text is far ahead, so the reveal never lags behind.
  const PACE = {
    instant: { cps: 0, catchup: 0 },
    smooth: { cps: 120, catchup: 2 },
    human: { cps: 45, catchup: 0.35 },
    slow: { cps: 18, catchup: 0.1 }
  };
  let pace = PACE.instant; // until the extension sends the setting
  const held = []; // messages that wait until the text above them has been typed out
  let draining = false;
  const IMMEDIATE = new Set(['pace', 'models', 'approvalMode', 'info', 'context']);
  const STREAM_PARTS = new Set(['delta', 'stream_end', 'stream_discard']);

  function startStream(id) {
    const body = addAgent('', 'streaming');
    streams.set(id, { id, body, text: '', frame: 0, shown: 0, carry: 0, last: 0, ended: false });
    updateStatus();
  }

  function paint(s) {
    s.frame = 0;
    renderText(s.body, s.text, true);
    scroll();
  }

  function addDelta(id, text) {
    const s = streams.get(id);
    if (!s) return;
    s.text += text;
    if (pace.cps) return schedule(s);
    // At most one repaint per frame, however fast the tokens arrive.
    if (!s.frame) s.frame = requestAnimationFrame(() => paint(s));
  }

  function schedule(s) {
    if (s.frame) return;
    s.last = Date.now();
    s.frame = requestAnimationFrame(() => type(s));
  }

  /** One animation frame of the typewriter: reveal a few more characters. */
  function type(s) {
    s.frame = 0;
    const now = Date.now();
    const dt = Math.min(0.25, Math.max(0, (now - s.last) / 1000));
    s.last = now;
    s.carry += (pace.cps + (s.text.length - s.shown) * pace.catchup) * dt;
    const n = Math.floor(s.carry);
    s.carry -= n;
    if (n > 0) {
      s.shown = Math.min(s.text.length, s.shown + n);
      // Never cut an emoji in half.
      const c = s.text.charCodeAt(s.shown - 1);
      if (c >= 0xd800 && c <= 0xdbff && s.shown < s.text.length) s.shown++;
      renderText(s.body, s.text.slice(0, s.shown), true);
      scroll();
    }
    if (s.shown < s.text.length) schedule(s);
    else if (s.ended) finish(s);
    else drain();
  }

  /** A stream whose text is complete (and fully shown). */
  function finish(s) {
    if (s.frame) cancelAnimationFrame(s.frame);
    s.frame = 0;
    renderText(s.body, s.text, false);
    s.body.classList.remove('streaming');
    streams.delete(s.id);
    updateStatus();
    scroll();
    drain();
  }

  function endStream(id, finalText) {
    const s = streams.get(id);
    if (!s) return;
    if (finalText !== undefined) s.text = finalText;
    s.ended = true;
    // The typewriter may still be behind: it finishes the stream when it has caught up.
    if (!pace.cps || s.shown >= s.text.length) finish(s);
    else schedule(s);
  }

  function discardStream(id) {
    const s = streams.get(id);
    if (!s) return;
    if (s.frame) cancelAnimationFrame(s.frame);
    s.body.remove();
    streams.delete(id);
    updateStatus();
    drain();
  }

  // ---------- keeping things in order while text is being typed ----------

  const revealing = () => pace.cps > 0 && [...streams.values()].some((s) => s.shown < s.text.length);

  /** Everything below a message that is still being typed waits for it, so the order stays natural. */
  function route(m) {
    if (m.type === 'history') held.length = 0;
    if (IMMEDIATE.has(m.type) || (STREAM_PARTS.has(m.type) && streams.has(m.id))) return handle(m);
    if (held.length || revealing()) held.push(m);
    else handle(m);
  }

  function drain() {
    if (draining) return;
    draining = true;
    try {
      while (held.length && !revealing()) {
        const m = held.shift();
        handle(m);
        if (m.type === 'stream_start') {
          // The rest of this stream is already queued: keep it together, in order.
          for (let i = 0; i < held.length; ) {
            if (held[i].id === m.id && STREAM_PARTS.has(held[i].type)) handle(held.splice(i, 1)[0]);
            else i++;
          }
        }
      }
    } finally {
      draining = false;
    }
  }

  /** Show all text at once (Stop, or a change of pace), including everything queued behind it. */
  function flushAll() {
    for (let round = 0; round < 50; round++) {
      for (const s of [...streams.values()]) {
        if (s.frame) cancelAnimationFrame(s.frame);
        s.frame = 0;
        s.shown = s.text.length;
        if (s.ended) finish(s);
        else renderText(s.body, s.text, true);
      }
      drain();
      if (!held.length && !revealing()) break;
    }
  }

  function setPace(value) {
    const known = Object.prototype.hasOwnProperty.call(PACE, value);
    pace = known ? PACE[value] : PACE.smooth;
    paceSelect.value = known ? value : 'smooth';
    flushAll();
  }

  // ---------- tools, approvals, notes ----------

  const LABELS = { running: 'Running', done: 'Done', error: 'Error', denied: 'Denied', stopped: 'Stopped' };

  function upsertTool(m) {
    let card = tools.get(m.id);
    if (!card) {
      const root = el('div');
      const head = el('div', 'head');
      const name = el('span', 'name');
      const badge = el('span', 'badge');
      head.appendChild(name);
      head.appendChild(badge);
      const args = el('div', 'args');
      const result = el('div', 'result');
      root.appendChild(head);
      root.appendChild(args);
      root.appendChild(result);
      root.className = 'tool';
      append(agentColumn(), root);
      card = { root, name, badge, args, result };
      tools.set(m.id, card);
    }
    // Keep the "enter" class off updates so the card does not animate twice.
    card.root.className = 'tool ' + m.status;
    card.name.textContent = m.name;
    card.badge.textContent = LABELS[m.status] || m.status;
    card.args.textContent = m.args || '';
    card.result.textContent = m.result || '';
    card.result.hidden = !m.result;
    updateStatus();
    scroll();
  }

  function addApproval(m) {
    const box = el('div', 'approval');
    const row = el('div', 'row');
    const allow = el('button', '', 'Allow');
    const deny = el('button', 'secondary', 'Deny');

    function answer(ok) {
      vscode.postMessage({ type: 'approve', id: m.id, ok });
      box.remove();
      updateStatus();
    }
    allow.onclick = () => answer(true);
    deny.onclick = () => answer(false);

    row.appendChild(allow);
    row.appendChild(deny);
    box.appendChild(el('div', 'title', 'Allow? ' + m.title));
    box.appendChild(el('pre', '', m.detail || ''));
    box.appendChild(row);
    append(agentColumn(), box);
    // An approval blocks the turn, so always bring it into view.
    stick = true;
    updateStatus();
    scroll();
  }

  function addNote(text) {
    append(agentColumn(), el('div', 'note', text));
    scroll();
  }

  function addAction(text) {
    const d = el('div', 'tool done');
    const h = el('div', 'head');
    h.appendChild(el('span', 'name', text));
    h.appendChild(el('span', 'badge', 'Done'));
    d.appendChild(h);
    append(agentColumn(), d);
  }

  // ---------- busy state and typing indicator ----------

  function updateStatus() {
    let label = '';
    if (busy) {
      if (list.querySelector('.approval')) label = 'Waiting for your approval';
      else if (streams.size) label = '';
      else if (list.querySelector('.tool.running')) label = 'Running tool';
      else label = 'Thinking';
    }
    typing.hidden = !label;
    if (typingLabel.textContent !== label) {
      typingLabel.textContent = label;
      since = Date.now();
      typingTime.textContent = '';
    }
    scroll();
  }

  function setBusy(value) {
    busy = value;
    sendBtn.disabled = value;
    modelSelect.disabled = value; // the model cannot change in the middle of a reply
    stopBtn.hidden = !value;
    stopBtn.disabled = false;
    clearInterval(clock);
    if (value) {
      // Slow CPU models can think for a long time: show that something is still happening.
      clock = setInterval(() => {
        const s = Math.round((Date.now() - since) / 1000);
        typingTime.textContent = !typing.hidden && s >= 3 ? s + 's' : '';
      }, 1000);
    } else {
      for (const id of [...streams.keys()]) endStream(id);
      list.querySelectorAll('.approval').forEach((n) => n.remove());
    }
    updateStatus();
  }

  // ---------- model picker ----------

  let modelKey = '';

  function showModels(m) {
    const names = m.models.includes(m.selected) || !m.selected ? m.models : [m.selected, ...m.models];
    modelSelect.title = m.error || (m.models.includes(m.selected) ? 'Model' : 'This model is not in the server list');
    // Do not rebuild an unchanged list: it would close the open dropdown.
    const key = JSON.stringify(names);
    if (key !== modelKey) {
      modelKey = key;
      modelSelect.textContent = '';
      for (const name of names) {
        const option = el('option', '', name);
        option.value = name;
        modelSelect.appendChild(option);
      }
    }
    modelSelect.value = m.selected;
  }

  modelSelect.onchange = () => vscode.postMessage({ type: 'setModel', model: modelSelect.value });
  // Re-read the list when the picker gets focus, e.g. after the SSH tunnel was started.
  modelSelect.onfocus = () => vscode.postMessage({ type: 'refreshModels' });

  // ---------- approval mode ----------

  const APPROVAL_HELP = {
    manual: 'Ask before every file write, command and MCP tool',
    autoWrite: 'Write and edit project files without asking. Commands and MCP tools still ask.',
    all: 'Everything runs without asking (internalLlm.autoApprove is on)'
  };

  function showApprovalMode(value) {
    // "all" only exists while the old autoApprove setting is on.
    let extra = [...approvalSelect.children].find((o) => o.value === 'all');
    if (value === 'all' && !extra) {
      extra = el('option', '', 'Auto all');
      extra.value = 'all';
      approvalSelect.appendChild(extra);
    } else if (value !== 'all' && extra) {
      extra.remove();
    }
    approvalSelect.value = value;
    approvalSelect.title = APPROVAL_HELP[value] || '';
    approvalSelect.className = value === 'manual' ? '' : 'auto';
  }

  approvalSelect.onchange = () => vscode.postMessage({ type: 'setApprovalMode', value: approvalSelect.value });
  paceSelect.onchange = () => vscode.postMessage({ type: 'setPace', value: paceSelect.value });

  // ---------- input ----------

  function resizeInput() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight + 2, 180) + 'px';
  }

  function send() {
    const text = input.value.trim();
    if (!text || busy) return;
    stick = true;
    addUser(text);
    input.value = '';
    vscode.setState({ draft: '' });
    resizeInput();
    setBusy(true);
    vscode.postMessage({ type: 'send', text });
  }

  sendBtn.onclick = send;
  stopBtn.onclick = () => {
    stopBtn.disabled = true;
    flushAll();
    vscode.postMessage({ type: 'stop' });
  };
  newBtn.onclick = () => vscode.postMessage({ type: 'new' });
  input.addEventListener('input', () => {
    vscode.setState({ draft: input.value });
    resizeInput();
  });
  input.addEventListener('keydown', (e) => {
    // isComposing: Enter confirms an IME candidate and must not send.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });

  // ---------- messages from the extension ----------

  function showHistory(messages) {
    for (const s of streams.values()) if (s.frame) cancelAnimationFrame(s.frame);
    streams.clear();
    tools.clear();
    agentStack = null;
    list.textContent = '';
    empty.hidden = false;
    animate = false;
    stick = true;
    for (const x of messages) {
      if (x.role === 'user') {
        addUser(x.content || '');
      } else {
        (x.actions || []).forEach(addAction);
        addAgent(x.content || '');
      }
    }
    animate = true;
    updateStatus();
    scroll();
  }

  function handle(m) {
    switch (m.type) {
      case 'history':
        showHistory(m.messages || []);
        break;
      case 'user':
        addUser(m.text);
        break;
      case 'approvalMode':
        showApprovalMode(m.value);
        break;
      case 'models':
        showModels(m);
        break;
      case 'context':
        info.textContent = infoText ? infoText + ' | ' + m.text : m.text;
        break;
      case 'info':
        infoText = m.text;
        info.textContent = m.text;
        break;
      case 'note':
        addNote(m.text);
        break;
      case 'stream_start':
        startStream(m.id);
        break;
      case 'delta':
        addDelta(m.id, m.text);
        break;
      case 'stream_end':
        endStream(m.id, m.text);
        break;
      case 'stream_discard':
        discardStream(m.id);
        break;
      case 'assistant':
        addAgent(m.text);
        break;
      case 'error':
        addAgent(m.text, 'error');
        break;
      case 'tool':
        upsertTool(m);
        break;
      case 'approval':
        addApproval(m);
        break;
      case 'busy':
        setBusy(m.value);
        break;
      case 'pace':
        setPace(m.value);
        break;
    }
  }

  window.addEventListener('message', (e) => route(e.data));

  input.value = vscode.getState()?.draft || '';
  resizeInput();
  vscode.postMessage({ type: 'ready' });
})();
