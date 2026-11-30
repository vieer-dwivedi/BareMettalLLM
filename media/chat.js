(function () {
  const vscode = acquireVsCodeApi();
  const chat = document.getElementById('chat');
  const input = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const stopBtn = document.getElementById('stop');
  const info = document.getElementById('info');
  const tools = new Map();

  function scroll() {
    chat.scrollTop = chat.scrollHeight;
  }

  // Render text with ``` fenced code blocks. Uses textContent only (no HTML injection).
  function renderText(el, text) {
    el.textContent = '';
    text.split('```').forEach((part, i) => {
      if (i % 2 === 1) {
        const nl = part.indexOf('\n');
        const code = nl >= 0 ? part.slice(nl + 1) : part;
        const pre = document.createElement('pre');
        const c = document.createElement('code');
        c.textContent = code.replace(/\n$/, '');
        pre.appendChild(c);
        el.appendChild(pre);
      } else if (part.trim()) {
        const d = document.createElement('div');
        d.className = 'txt';
        d.textContent = part.replace(/^\n+|\n+$/g, '');
        el.appendChild(d);
      }
    });
  }

  function addMsg(role, text) {
    const div = document.createElement('div');
    div.className = 'msg ' + role;
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = role === 'user' ? 'You' : role === 'error' ? 'Error' : 'Assistant';
    const body = document.createElement('div');
    renderText(body, text);
    div.appendChild(who);
    div.appendChild(body);
    chat.appendChild(div);
    scroll();
  }

  function upsertTool(m) {
    let el = tools.get(m.id);
    if (!el) {
      el = document.createElement('div');
      el.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'head';
      const args = document.createElement('div');
      args.className = 'args';
      const result = document.createElement('div');
      result.className = 'result';
      el.appendChild(head);
      el.appendChild(args);
      el.appendChild(result);
      chat.appendChild(el);
      tools.set(m.id, el);
    }
    el.className = 'tool ' + m.status;
    const icon = { running: '...', done: 'OK', error: 'ERROR', denied: 'DENIED' }[m.status] || '';
    el.children[0].textContent = `Tool: ${m.name}  [${icon}]`;
    el.children[1].textContent = m.args || '';
    el.children[2].textContent = m.result || '';
    el.children[2].hidden = !m.result;
    scroll();
  }

  function addApproval(m) {
    const box = document.createElement('div');
    box.className = 'approval';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = 'Allow? ' + m.title;
    const pre = document.createElement('pre');
    pre.textContent = m.detail || '';
    const row = document.createElement('div');
    row.className = 'row';
    const allow = document.createElement('button');
    allow.textContent = 'Allow';
    const deny = document.createElement('button');
    deny.textContent = 'Deny';
    deny.className = 'secondary';

    function answer(ok) {
      vscode.postMessage({ type: 'approve', id: m.id, ok });
      box.remove();
    }
    allow.onclick = () => answer(true);
    deny.onclick = () => answer(false);

    row.appendChild(allow);
    row.appendChild(deny);
    box.appendChild(title);
    box.appendChild(pre);
    box.appendChild(row);
    chat.appendChild(box);
    scroll();
  }

  function addNote(text) {
    const d = document.createElement('div');
    d.className = 'note';
    d.textContent = text;
    chat.appendChild(d);
    scroll();
  }

  function addAction(text) {
    const d = document.createElement('div');
    d.className = 'tool done';
    const h = document.createElement('div');
    h.className = 'head';
    h.textContent = 'Action: ' + text;
    d.appendChild(h);
    chat.appendChild(d);
  }

  function send() {
    const text = input.value.trim();
    if (!text || sendBtn.disabled) return;
    addMsg('user', text);
    input.value = '';
    vscode.postMessage({ type: 'send', text });
  }

  sendBtn.onclick = send;
  stopBtn.onclick = () => vscode.postMessage({ type: 'stop' });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  window.addEventListener('message', (e) => {
    const m = e.data;
    switch (m.type) {
      case 'history':
        chat.textContent = '';
        tools.clear();
        (m.messages || []).forEach((x) => {
          addMsg(x.role === 'user' ? 'user' : 'assistant', x.content || '');
          (x.actions || []).forEach((a) => addAction(a));
        });
        break;
      case 'note':
        addNote(m.text);
        break;
      case 'info':
        info.textContent = m.text;
        break;
      case 'assistant':
        addMsg('assistant', m.text);
        break;
      case 'error':
        addMsg('error', m.text);
        break;
      case 'tool':
        upsertTool(m);
        break;
      case 'approval':
        addApproval(m);
        break;
      case 'busy':
        sendBtn.disabled = m.value;
        stopBtn.hidden = !m.value;
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
