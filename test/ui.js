// Runs media/chat.js against a tiny fake DOM (logic only, not visuals): node test/ui.js
const assert = require('assert');

class El {
  constructor(tag) {
    Object.assign(this, { tag, children: [], parent: null, dataset: {}, className: '', hidden: false, style: {}, _text: '' });
    Object.assign(this, { value: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} });
    const names = () => this.className.split(' ').filter(Boolean);
    this.classList = {
      add: (c) => (this.className = [...new Set([...names(), c])].join(' ')),
      remove: (c) => (this.className = names().filter((x) => x !== c).join(' ')),
      contains: (c) => names().includes(c)
    };
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  get firstChild() {
    return this.children[0];
  }
  get lastChild() {
    return this.children[this.children.length - 1];
  }
  appendChild(c) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  replaceChild(n, o) {
    n.parent = this;
    this.children[this.children.indexOf(o)] = n;
  }
  removeChild(c) {
    this.children.splice(this.children.indexOf(c), 1);
  }
  remove() {
    this.parent?.removeChild(this);
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  querySelectorAll(selector) {
    const wanted = selector.split('.').filter(Boolean);
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (wanted.every((w) => c.classList.contains(w))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

const ids = {};
const sent = [];
const frames = [];
let onMessage;
global.document = {
  getElementById: (id) => (ids[id] = ids[id] || new El('div')),
  createElement: (tag) => new El(tag)
};
global.window = { addEventListener: (_t, fn) => (onMessage = fn) };
global.requestAnimationFrame = (fn) => frames.push(fn);
global.cancelAnimationFrame = (n) => (frames[n - 1] = null);
global.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(m), getState: () => undefined, setState: () => {} });

require('../media/chat.js');

const send = (data) => onMessage({ data });
const paint = () => frames.splice(0).forEach((f) => f && f());
const list = ids.messages;

assert.strictEqual(sent[0].type, 'ready');

ids.input.value = 'hello';
ids.send.onclick();
assert.deepStrictEqual(sent.at(-1), { type: 'send', text: 'hello' });
assert.strictEqual(list.children[0].className, 'turn user enter');
assert.strictEqual(ids.send.disabled, true);
assert.strictEqual(ids.typing.hidden, false);

send({ type: 'stream_start', id: 's1' });
assert.strictEqual(ids.typing.hidden, true);
assert.strictEqual(list.children[1].className, 'turn agent enter');
const bubble = list.querySelector('.bubble.streaming');

send({ type: 'delta', id: 's1', text: 'Here:\n```py\nprint(1)' });
send({ type: 'delta', id: 's1', text: '\n`' });
paint();
assert.deepStrictEqual(bubble.children.map((c) => [c.dataset.kind, c.textContent]), [['txt', 'Here:'], ['code', 'print(1)']]);
const codeBlock = bubble.children[1];
send({ type: 'delta', id: 's1', text: '``\nDone <b>x</b>' });
paint();
assert.strictEqual(bubble.children[1], codeBlock, 'existing blocks are updated in place');
send({ type: 'stream_end', id: 's1' });
assert.strictEqual(bubble.children[2].textContent, 'Done <b>x</b>');
assert.ok(!bubble.classList.contains('streaming'));

send({ type: 'tool', id: 't1', name: 'run_command', args: '{}', status: 'running' });
assert.strictEqual(ids['typing-label'].textContent, 'Running tool');
send({ type: 'approval', id: '1', title: 'Run command', detail: 'ls' });
assert.strictEqual(ids['typing-label'].textContent, 'Waiting for your approval');
const box = list.querySelector('.approval');
box.lastChild.children[0].onclick();
assert.deepStrictEqual(sent.at(-1), { type: 'approve', id: '1', ok: true });
send({ type: 'tool', id: 't1', name: 'run_command', args: '{}', status: 'done', result: 'ok' });
assert.strictEqual(list.querySelectorAll('.tool').length, 1);
assert.strictEqual(list.children.length, 2, 'one user turn and one agent turn');

send({ type: 'stream_start', id: 's2' });
send({ type: 'stream_discard', id: 's2' });
send({ type: 'error', text: 'boom' });
send({ type: 'busy', value: false });
assert.strictEqual(ids.send.disabled, false);
assert.strictEqual(ids.typing.hidden, true);
assert.ok(list.querySelector('.bubble.error'));

send({ type: 'history', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', actions: ['Create file: x'] }] });
assert.deepStrictEqual(list.children.map((c) => c.className), ['turn user', 'turn agent']);

// Model picker
send({ type: 'models', models: ['a:1', 'b:2'], selected: 'b:2', error: '' });
assert.deepStrictEqual(ids.model.children.map((o) => o.value), ['a:1', 'b:2']);
assert.strictEqual(ids.model.value, 'b:2');
ids.model.value = 'a:1';
ids.model.onchange();
assert.deepStrictEqual(sent.at(-1), { type: 'setModel', model: 'a:1' });
send({ type: 'busy', value: true });
assert.strictEqual(ids.model.disabled, true);
send({ type: 'busy', value: false });
send({ type: 'models', models: [], selected: 'c:3', error: 'offline' });
assert.deepStrictEqual(ids.model.children.map((o) => o.value), ['c:3']);
assert.strictEqual(ids.model.title, 'offline');

// Approval picker
send({ type: 'approvalMode', value: 'autoWrite' });
assert.strictEqual(ids.approval.value, 'autoWrite');
ids.approval.value = 'manual';
ids.approval.onchange();
assert.deepStrictEqual(sent.at(-1), { type: 'setApprovalMode', value: 'manual' });
send({ type: 'approvalMode', value: 'all' });
assert.deepStrictEqual(ids.approval.children.map((o) => o.value), ['all']);
send({ type: 'approvalMode', value: 'manual' });
assert.strictEqual(ids.approval.children.length, 0);

// Pace: text is typed out, and later messages wait for it
send({ type: 'history', messages: [] });
send({ type: 'pace', value: 'human' });
assert.strictEqual(ids.pace.value, 'human');
ids.pace.value = 'slow';
ids.pace.onchange();
assert.deepStrictEqual(sent.at(-1), { type: 'setPace', value: 'slow' });
send({ type: 'pace', value: 'human' });

let clock = 1000;
Date.now = () => clock;
send({ type: 'busy', value: true });
send({ type: 'stream_start', id: 's9' });
send({ type: 'delta', id: 's9', text: 'x'.repeat(90) });
send({ type: 'stream_end', id: 's9' });
send({ type: 'tool', id: 't9', name: 'run_command', args: '{}', status: 'running' });
send({ type: 'busy', value: false });
const typed = list.querySelector('.bubble.streaming');
assert.ok(typed, 'the bubble is still being typed');
assert.strictEqual(list.querySelectorAll('.tool').length, 0, 'the tool card waits for the text above it');
assert.strictEqual(ids.send.disabled, true, 'busy:false waits too');
clock += 100;
paint();
const partial = typed.textContent.length;
assert.ok(partial > 0 && partial < 90, `partly typed (${partial})`);
for (let i = 0; i < 60 && list.querySelectorAll('.tool').length === 0; i++) {
  clock += 100;
  paint();
}
assert.strictEqual(typed.textContent, 'x'.repeat(90));
assert.ok(!typed.classList.contains('streaming'));
assert.strictEqual(list.querySelectorAll('.tool').length, 1);
assert.strictEqual(ids.send.disabled, false);

// A second stream and its tool card keep their order
send({ type: 'busy', value: true });
send({ type: 'stream_start', id: 's10' });
send({ type: 'delta', id: 's10', text: 'y'.repeat(200) });
send({ type: 'stream_end', id: 's10' });
send({ type: 'stream_start', id: 's11' });
send({ type: 'delta', id: 's11', text: 'next' });
send({ type: 'stream_end', id: 's11' });
send({ type: 'tool', id: 't10', name: 'run_command', args: '{}', status: 'running' });
assert.strictEqual(list.querySelectorAll('.tool').length, 1, 'later messages wait');
// Stop shows everything at once
ids.stop.onclick();
assert.strictEqual(list.querySelectorAll('.tool').length, 2);
assert.deepStrictEqual(
  list.querySelectorAll('.bubble').map((b) => b.textContent.slice(0, 4)),
  ['xxxx', 'yyyy', 'next']
);
send({ type: 'busy', value: false });

// Back to instant: text appears as it arrives
send({ type: 'pace', value: 'instant' });
send({ type: 'busy', value: true });
send({ type: 'stream_start', id: 's12' });
send({ type: 'delta', id: 's12', text: 'z'.repeat(50) });
send({ type: 'stream_end', id: 's12' });
send({ type: 'tool', id: 't12', name: 'run_command', args: '{}', status: 'running' });
assert.strictEqual(list.querySelectorAll('.tool').length, 3, 'no waiting in instant mode');
send({ type: 'busy', value: false });

console.log('UI LOGIC OK');
process.exit(0);
