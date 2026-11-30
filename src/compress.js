/**
 * Context management for small context windows. No dependencies, no VS Code.
 *
 * The full history stays on disk. Each request only gets:
 *   1. recent turns, compressed (old code blocks and long text are cut down)
 *   2. a rolling summary of older turns
 *   3. recall: old turns that match the current question (BM25 keyword search)
 *   4. memory notes and project info, each with its own token cap
 */

// Deliberately a little pessimistic: code averages 3-4 characters per token.
const CHARS_PER_TOKEN = 3.3;
const MARGIN_TOKENS = 80;
const OMITTED = '[omitted';

const tokens = (s) => Math.ceil(String(s ?? '').length / CHARS_PER_TOKEN);
const messageTokens = (m) => 4 + tokens(m.content) + (m.tool_calls ? tokens(JSON.stringify(m.tool_calls)) : 0);
const totalTokens = (list) => list.reduce((n, m) => n + messageTokens(m), 0);

/** Keep the start and the end of a long text. */
function headTail(text, maxTokens, hint = '') {
  const s = String(text ?? '');
  if (tokens(s) <= maxTokens) return s;
  const max = Math.floor(maxTokens * CHARS_PER_TOKEN);
  const marker = `\n...[cut to save context${hint}]...\n`;
  const room = max - marker.length;
  if (room <= 0) return s.slice(0, Math.max(0, max));
  const head = Math.ceil(room * 0.65);
  return s.slice(0, head) + marker + s.slice(s.length - (room - head));
}

/** Replace code blocks by a one-line placeholder: the real files are on disk. */
function stripCode(text) {
  return String(text ?? '').replace(/```([\w+-]*)[^\n]*\n([\s\S]*?)(```|$)/g, (whole, lang, code) => {
    const lines = code.replace(/\n$/, '').split('\n').length;
    return lines <= 3 ? whole : `[code omitted: ${lang || 'text'}, ${lines} lines]`;
  });
}

// ---------- recall (BM25) ----------

const STOP = new Set(
  (
    'a an and are as at be been but by can could do does did for from had has have how i if in into is it its me my no not of on or ' +
    'our please so some that the their them then there these they this to us was we were what when where which who why will with would ' +
    'you your also just now use using used want need make create write add file files code run show tell give get set new ok okay yes ' +
    'thanks continue again more about earlier before same one'
  ).split(' ')
);

function terms(text) {
  return (String(text ?? '').toLowerCase().match(/[a-z0-9_]+/g) || [])
    .flatMap((w) => (w.includes('_') ? [w, ...w.split('_')] : [w]))
    .map((w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w))
    .filter((w) => w.length > 1 && !STOP.has(w));
}

/** Rank documents against the query. Returns [{index, score}] best first, only real matches. */
function rank(query, docs) {
  const q = [...new Set(terms(query))];
  if (!q.length || !docs.length) return [];
  const bags = docs.map((d) => {
    const bag = new Map();
    const list = terms(d);
    for (const t of list) bag.set(t, (bag.get(t) || 0) + 1);
    return { bag, length: list.length };
  });
  const average = bags.reduce((n, b) => n + b.length, 0) / bags.length || 1;
  const idf = new Map(
    q.map((t) => {
      const df = bags.filter((b) => b.bag.has(t)).length;
      return [t, Math.log(1 + (bags.length - df + 0.5) / (df + 0.5))];
    })
  );
  return bags
    .map((b, index) => {
      let score = 0;
      for (const t of q) {
        const f = b.bag.get(t);
        if (f) score += (idf.get(t) * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * b.length) / average));
      }
      return { index, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index);
}

/** Group a flat message list into turns that each start with a user message. */
function toTurns(messages) {
  const turns = [];
  messages.forEach((m, i) => {
    if (m.role === 'user' || !turns.length) turns.push({ start: i, messages: [] });
    turns[turns.length - 1].messages.push(m);
  });
  return turns;
}

function compactTurn(turn, { userCap, replyCap, keepCode }) {
  return turn.messages.map((m) => ({
    role: m.role === 'user' ? 'user' : 'assistant',
    content:
      m.role === 'user' ? headTail(m.content, userCap) : headTail(keepCode ? m.content : stripCode(m.content), replyCap)
  }));
}

/** The newest turns that fit, newest first so the latest is never the one left out. */
function recentWindow(turns, budget, maxMessages) {
  const picked = [];
  let used = 0;
  let count = 0;
  let first = turns.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    const latest = i === turns.length - 1;
    if (!latest && count + turns[i].messages.length > maxMessages) break;
    let msgs = compactTurn(turns[i], { userCap: latest ? 300 : 150, replyCap: latest ? 450 : 150, keepCode: latest });
    if (latest && totalTokens(msgs) > budget) {
      const each = Math.floor(budget / msgs.length) - 6;
      if (each < 30) break;
      msgs = compactTurn(turns[i], { userCap: each, replyCap: each, keepCode: false });
    }
    const size = totalTokens(msgs);
    if (used + size > budget) break;
    picked.unshift(...msgs);
    used += size;
    count += turns[i].messages.length;
    first = i;
  }
  return { messages: picked, first };
}

function recall(query, turns, budget, limit = 3) {
  const docs = turns.map((t) => t.messages.map((m) => `${m.content} ${(m.actions || []).join(' ')}`).join(' '));
  const chosen = [];
  let used = 0;
  for (const { index } of rank(query, docs)) {
    if (chosen.length >= limit) break;
    const parts = turns[index].messages.map((m) => {
      const who = m.role === 'user' ? 'User' : 'Assistant';
      const did = m.actions?.length ? ` [actions: ${m.actions.join('; ')}]` : '';
      return `${who}: ${headTail(stripCode(m.content), 80)}${did}`;
    });
    const text = headTail(parts.join('\n'), Math.min(180, budget));
    if (used + tokens(text) > budget) continue;
    used += tokens(text);
    chosen.push({ index, text });
  }
  // Oldest first reads naturally.
  return chosen.sort((a, b) => a.index - b.index).map((c) => c.text);
}

/** All notes if they fit, otherwise the ones matching the question, then the newest. */
function selectMemory(memory, query, budget) {
  const lines = String(memory || '')
    .split('\n')
    .filter((l) => l.trim());
  if (tokens(lines.join('\n')) <= budget) return lines.join('\n');
  const matched = rank(query, lines).map((r) => r.index);
  const order = [...new Set([...matched, ...lines.map((_, i) => lines.length - 1 - i)])];
  const keep = new Set();
  let used = 0;
  for (const i of order) {
    const size = tokens(lines[i]) + 1;
    if (used + size > budget) continue;
    used += size;
    keep.add(i);
  }
  return lines.filter((_, i) => keep.has(i)).join('\n');
}

/** Token limits derived from the model's context window. */
function limits(contextWindow) {
  const window = Math.max(2048, Number(contextWindow) || 4096);
  const reserve = Math.min(2048, Math.max(768, Math.round(window * 0.28)));
  return { window, reserve, input: window - reserve - MARGIN_TOKENS };
}

/** How long a reply may be, given what the prompt already uses. */
function replyTokens(contextWindow, promptTokens) {
  const { window } = limits(contextWindow);
  return Math.max(256, Math.min(2048, window - promptTokens - MARGIN_TOKENS));
}

/**
 * Assemble the context for a new turn.
 * @returns {{system:string, history:object[], userContent:string, inputBudget:number, stats:object}}
 */
function buildContext({ text, state, memory, rules, folder, tree, fixedTokens, contextWindow, maxHistory }) {
  const { input } = limits(contextWindow);
  const base = [rules, folder].filter(Boolean).join('\n\n');
  const free = Math.max(0, input - fixedTokens - tokens(base) - tokens(text));
  const share = (fraction, max) => Math.min(max, Math.floor(free * fraction));

  const memoryText = selectMemory(memory, text, share(0.18, 350));
  const summary = state.summary ? headTail(state.summary, share(0.18, 350)) : '';
  const treeText = tree ? headTail(tree, share(0.14, 220)) : '';
  const actions = (state.messages || []).flatMap((m) => m.actions || []).slice(-6);
  const actionText = actions.length ? headTail('- ' + actions.join('\n- '), share(0.08, 120)) : '';

  // Order matters: the most stable parts come first, so the server can reuse its prompt cache.
  const system = [
    base,
    memoryText && `Project memory (saved notes):\n${memoryText}`,
    treeText && `Project files:\n${treeText}`,
    summary && `Summary of earlier conversation:\n${summary}`,
    actionText && `Recent actions you took:\n${actionText}`
  ]
    .filter(Boolean)
    .join('\n\n');

  const left = Math.max(0, input - fixedTokens - tokens(system) - tokens(text));
  const recallCap = share(0.22, 450);
  const turns = toTurns(state.messages || []);
  const recent = recentWindow(turns, Math.max(0, left - recallCap), maxHistory);
  const older = turns.slice(0, recent.first);
  const recalled = recall(text, older, Math.min(recallCap, Math.max(0, left - totalTokens(recent.messages) - 40)));

  // Recall changes with every question, so it travels with the question, not in the system prompt.
  const userContent = recalled.length
    ? 'Notes from earlier in this chat, for reference only (files may have changed since):\n' +
      recalled.join('\n---\n') +
      `\n\nCurrent request:\n${text}`
    : text;

  const windowStart = recent.first < turns.length ? turns[recent.first].start : (state.messages || []).length;
  return {
    system,
    history: recent.messages,
    userContent,
    inputBudget: input,
    windowStart,
    stats: { recent: recent.messages.length, recalled: recalled.length }
  };
}

function stubArguments(call) {
  try {
    const args = JSON.parse(call.function.arguments || '{}');
    let changed = false;
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === 'string' && value.length > 200) {
        args[key] = `${OMITTED}: ${value.length} characters]`;
        changed = true;
      }
    }
    return changed ? { ...call, function: { ...call.function, arguments: JSON.stringify(args) } } : call;
  } catch {
    return call;
  }
}

/**
 * Shrink the messages of a running turn to the budget, cheapest loss first.
 * Returns a copy; convo itself is not changed.
 * @param {object[]} convo        history, then the current user message, then tool rounds
 * @param {number}   historyCount how many leading messages are history
 */
function fitConvo(convo, historyCount, budget) {
  let list = convo.map((m) => ({ ...m }));
  const over = () => totalTokens(list) - budget;
  if (over() <= 0) return list;

  // 1. Earlier tool rounds: their results and large arguments are no longer needed in full.
  let lastRound = -1;
  list.forEach((m, i) => {
    if (m.tool_calls) lastRound = i;
  });
  for (let i = 0; i < lastRound && over() > 0; i++) {
    const m = list[i];
    if (m.role === 'tool' && tokens(m.content) > 60) {
      m.content = `${OMITTED}: old tool result. Call the tool again if you need it]`;
    }
    if (m.tool_calls) m.tool_calls = m.tool_calls.map(stubArguments);
  }

  // 2. Oldest history first.
  let history = historyCount;
  while (history > 0 && over() > 0) {
    let n = 1;
    while (n < history && list[n].role !== 'user') n++;
    list = list.slice(n);
    history -= n;
  }

  // 3. Cut down what is left, largest first. The current request is never cut.
  const cuttable = list
    .filter((m, i) => i !== history && typeof m.content === 'string')
    .sort((a, b) => b.content.length - a.content.length);
  for (const m of cuttable) {
    if (over() <= 0) break;
    const hint = m.role === 'tool' ? '; use read_file with start_line and end_line to see more' : '';
    m.content = headTail(m.content, Math.max(80, tokens(m.content) - over()), hint);
  }
  return list;
}

module.exports = {
  OMITTED,
  tokens,
  totalTokens,
  headTail,
  stripCode,
  rank,
  selectMemory,
  limits,
  replyTokens,
  buildContext,
  fitConvo
};
