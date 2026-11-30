const vscode = require('vscode');

const MAX_ATTEMPTS = 3;
// CPU models can take minutes to produce the first token; after that, silence means the stream is stuck.
const FIRST_CHUNK_TIMEOUT_MS = 600000;
const IDLE_TIMEOUT_MS = 120000;
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const REPEAT_LOOP = /repeat limit|prediction aborted/i;
// Network failures where the request never reached the model, so sending it again is safe.
const CONNECT_ERROR = /ECONNREFUSED|ECONNRESET|EPIPE|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET/;

const newCallId = () => `call_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function abortError() {
  const e = new Error('Stopped');
  e.name = 'AbortError';
  return e;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Merge one streamed tool_calls fragment into the list of calls being built. */
function mergeToolCall(calls, byIndex, part) {
  const index = part.index ?? (part.id ? `id:${part.id}` : calls.length ? 'last' : 0);
  let call = index === 'last' ? calls[calls.length - 1] : byIndex.get(index);
  // Some servers reuse the same index for different calls: a new id means a new call.
  if (!call || (part.id && call.id && part.id !== call.id)) {
    call = { id: part.id || '', type: 'function', function: { name: '', arguments: '' } };
    calls.push(call);
    byIndex.set(index, call);
  }
  if (part.id) call.id = part.id;
  const fn = part.function || {};
  if (fn.name && !call.function.name) call.function.name = fn.name;
  if (typeof fn.arguments === 'string') call.function.arguments += fn.arguments;
  else if (fn.arguments) call.function.arguments = JSON.stringify(fn.arguments);
}

function finishMessage(content, calls, finishReason) {
  const msg = { role: 'assistant', content: content || null, finish_reason: finishReason || null };
  if (calls.length) {
    msg.tool_calls = calls.map((c) => ({ ...c, id: c.id || newCallId() }));
  }
  return msg;
}

/** Server ignored "stream: true" and sent one JSON document. */
function fromJson(data, onDelta) {
  if (data?.error) throw new Error('LLM API error: ' + (data.error.message || JSON.stringify(data.error)));
  const choice = data?.choices?.[0];
  let content;
  let calls = [];
  if (choice?.message) {
    content = choice.message.content || '';
    calls = (choice.message.tool_calls || []).map((c) => {
      const args = c.function?.arguments;
      return {
        id: c.id || '',
        type: 'function',
        function: {
          name: c.function?.name || '',
          arguments: typeof args === 'string' ? args : JSON.stringify(args || {})
        }
      };
    });
  } else {
    // Fallback for non-OpenAI shapes; adjust here if your internal API differs.
    content = data?.content ?? data?.response;
    if (typeof content !== 'string') {
      throw new Error('Unexpected LLM response shape: ' + JSON.stringify(data).slice(0, 500));
    }
  }
  if (content) onDelta(content);
  return finishMessage(content, calls, choice?.finish_reason);
}

/** Read an OpenAI-style server-sent event stream. */
async function readStream(res, onDelta, touch) {
  if (!res.body) throw new Error('LLM API returned an empty response');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const calls = [];
  const byIndex = new Map();
  let buffer = '';
  let content = '';
  let finishReason = null;
  let done = false;
  let chunks = 0;

  function handleLine(line) {
    if (!line.startsWith('data:')) return; // comments, "event:" lines, blank separators
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      done = true;
      return;
    }
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      throw new Error('Bad data in LLM stream: ' + data.slice(0, 200));
    }
    if (json.error) throw new Error('LLM API error: ' + (json.error.message || JSON.stringify(json.error)));
    chunks++;
    const choice = json.choices?.[0];
    if (!choice) return; // e.g. usage-only chunk
    const delta = choice.delta || choice.message || {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onDelta(delta.content);
    }
    for (const part of delta.tool_calls || []) mergeToolCall(calls, byIndex, part);
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  try {
    while (!done) {
      const { value, done: eof } = await reader.read();
      if (eof) break;
      touch();
      buffer += decoder.decode(value, { stream: true });
      let i;
      while (!done && (i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).replace(/\r$/, '');
        buffer = buffer.slice(i + 1);
        handleLine(line);
      }
    }
    buffer += decoder.decode();
    if (!done && buffer.trim()) handleLine(buffer.trim());
  } finally {
    reader.cancel().catch(() => {});
  }

  if (!chunks) throw new Error('LLM API sent no data. Check that the URL is an OpenAI-compatible chat endpoint.');
  if (!done && !finishReason) throw new Error('The connection closed before the reply was complete.');
  return finishMessage(content, calls, finishReason);
}

/** One HTTP request, with Stop support and an idle watchdog. */
async function request(url, body, signal, onDelta) {
  if (signal?.aborted) throw abortError();
  const controller = new AbortController();
  let timedOut = false;
  let timer;
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
  };
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  arm(FIRST_CHUNK_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`LLM API error ${res.status}: ${text.slice(0, 500)}`);
      err.status = res.status;
      throw err;
    }
    if ((res.headers.get('content-type') || '').includes('application/json')) {
      return fromJson(await res.json(), onDelta);
    }
    return await readStream(res, onDelta, () => arm(IDLE_TIMEOUT_MS));
  } catch (err) {
    if (signal?.aborted) throw abortError();
    if (timedOut) throw new Error('The LLM stopped responding (timed out).');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Some models (e.g. qwen2.5-coder) write a tool call as plain text instead of using "tool_calls":
//   {"name": "create_file", "arguments": {...}}   optionally inside ``` or <tool_call> tags.

/** True while the reply so far may still turn out to be a text tool call. */
function mayBeToolCall(text) {
  let t = text.trimStart();
  for (const opener of ['<tool_call>', '```json', '```']) {
    if (opener.startsWith(t)) return true;
    if (t.startsWith(opener)) {
      t = t.slice(opener.length);
      break;
    }
  }
  const head = t.slice(0, 40).replace(/\s/g, '');
  const expected = '{"name":';
  return expected.startsWith(head) || head.startsWith(expected);
}

/** Small models often put real line breaks inside JSON strings, which is invalid JSON. */
function escapeInStrings(json) {
  const escapes = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };
  return json.replace(/"(?:[^"\\]|\\[\s\S])*"/g, (s) => s.replace(/[\n\r\t]/g, (c) => escapes[c]));
}

/**
 * Parse a reply that consists ONLY of calls to known tools; otherwise return [].
 * JSON that is merely quoted inside an explanation is never executed.
 */
function parseTextToolCalls(content, toolNames) {
  const text = String(content || '').trim();
  let blocks;
  if (text.startsWith('<tool_call>')) {
    const tag = /<tool_call>([\s\S]*?)<\/tool_call>/g;
    if (text.replace(tag, '').trim()) return [];
    blocks = [...text.matchAll(tag)].map((m) => m[1]);
  } else {
    const fenced = text.match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/);
    blocks = [fenced ? fenced[1] : text];
  }
  const calls = [];
  for (const block of blocks) {
    let value;
    try {
      value = JSON.parse(escapeInStrings(block.trim()));
    } catch {
      return [];
    }
    const args = value?.arguments;
    if (!toolNames.has(value?.name) || !args || typeof args !== 'object' || Array.isArray(args)) return [];
    calls.push({ id: newCallId(), type: 'function', function: { name: value.name, arguments: JSON.stringify(args) } });
  }
  return calls;
}

/**
 * Tool calls written inside ``` blocks in the middle of a normal reply, e.g. "Next I will create the
 * venv:" followed by a fenced {"name": ..., "arguments": ...}. Only complete fenced blocks that parse as
 * a call to a known tool count. Returns the calls and the prose with those blocks cut out.
 */
function extractEmbeddedToolCalls(content, toolNames) {
  const text = String(content || '');
  const fence = /^[ \t]*```[\w+-]*[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;
  const calls = [];
  let prose = text;
  for (const m of text.matchAll(fence)) {
    let value;
    try {
      value = JSON.parse(escapeInStrings(m[1].trim()));
    } catch {
      continue;
    }
    const args = value?.arguments;
    if (!toolNames.has(value?.name) || !args || typeof args !== 'object' || Array.isArray(args)) continue;
    calls.push({ id: newCallId(), type: 'function', function: { name: value.name, arguments: JSON.stringify(args) } });
    prose = prose.replace(m[0], '');
    if (calls.length >= 3) break;
  }
  return { calls, prose: prose.replace(/\n{3,}/g, '\n\n').trim() };
}

/** One request. Text that looks like a tool call is held back until we know what it is. */
async function requestWithTextTools(url, body, signal, onDelta, embedded = true) {
  const toolNames = new Set((body.tools || []).map((t) => t.function.name));
  if (!toolNames.size) return request(url, body, signal, onDelta);

  let held = '';
  let holding = true;
  const msg = await request(url, body, signal, (piece) => {
    if (!holding) return onDelta(piece);
    held += piece;
    if (!mayBeToolCall(held)) {
      holding = false;
      onDelta(held);
    }
  });
  if (!msg.tool_calls) {
    const calls = parseTextToolCalls(msg.content, toolNames);
    if (calls.length) return { ...msg, content: null, tool_calls: calls };
    if (embedded) {
      const found = extractEmbeddedToolCalls(msg.content, toolNames);
      if (found.calls.length) {
        // Nothing was shown yet when the reply was held back: show only what the model said.
        if (holding && found.prose) onDelta(found.prose);
        return { ...msg, content: found.prose || null, tool_calls: found.calls };
      }
    }
  }
  if (holding && held) onDelta(held);
  return msg;
}

/**
 * Call an OpenAI-compatible chat endpoint (with optional tool calling), streaming the reply.
 * No authentication for now.
 * @param {object[]} messages  chat messages (user/assistant/tool)
 * @param {object[]} tools     OpenAI "tools" definitions (may be empty)
 * @param {string} extraSystem extra text appended to the system prompt
 * @param {{signal?:AbortSignal, maxTokens?:number, onDelta?:(text:string)=>void, onRetry?:(reason:string)=>void, embeddedTools?:boolean}} [opts]
 *        onRetry means: throw away any text received so far, the request is starting again.
 *        embeddedTools: also run tool calls written as ``` blocks inside a normal reply (default true).
 *        When such a call is found, content holds only the prose around it.
 * @returns {Promise<{role:string, content:string|null, tool_calls?:object[], finish_reason:string|null}>}
 */
async function callLlm(messages, tools, extraSystem, opts = {}) {
  const { signal, maxTokens = 2048, onDelta = () => {}, onRetry = () => {}, embeddedTools = true } = opts;
  const cfg = vscode.workspace.getConfiguration('internalLlm');
  const url = (cfg.get('apiUrl') || '').trim();
  const model = cfg.get('model');
  const systemPrompt = [cfg.get('systemPrompt'), extraSystem].filter(Boolean).join('\n\n');

  if (!url) {
    throw new Error('API URL is not set. Go to Settings and set "internalLlm.apiUrl".');
  }

  let body = {
    model,
    stream: true,
    temperature: cfg.get('temperature', 0.2),
    // Guard against small models looping ("token repeat limit reached").
    frequency_penalty: 0.3,
    max_tokens: maxTokens,
    messages: [{ role: 'system', content: systemPrompt }, ...messages]
  };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  let loopRetried = false;
  for (let attempt = 1; ; attempt++) {
    let received = '';
    try {
      return await requestWithTextTools(
        url,
        body,
        signal,
        (text) => {
          received += text;
          onDelta(text);
        },
        embeddedTools
      );
    } catch (err) {
      if (err.name === 'AbortError') {
        err.partial = received;
        throw err;
      }
      // The model got stuck repeating itself: retry once with more randomness and a stronger penalty.
      if (!loopRetried && REPEAT_LOOP.test(err.message)) {
        loopRetried = true;
        body = { ...body, temperature: 0.7, frequency_penalty: 0.6, presence_penalty: 0.3 };
        onRetry('The model started repeating itself. Retrying...');
        continue;
      }
      const cause = `${err.cause?.code || ''} ${err.cause?.message || ''}`;
      // Only retry when nothing was shown yet.
      if (!received && attempt < MAX_ATTEMPTS && (RETRY_STATUS.has(err.status) || CONNECT_ERROR.test(cause))) {
        onRetry(`LLM not reachable. Retrying (${attempt}/${MAX_ATTEMPTS - 1})...`);
        await sleep(1000 * attempt, signal);
        continue;
      }
      if (err.message === 'fetch failed' || err.message === 'terminated') {
        const e = new Error(`Connection to the LLM failed (${cause.trim() || err.message}). Check that the server (or your SSH tunnel) is running for ${url}`);
        e.partial = received;
        throw e;
      }
      err.partial = received;
      throw err;
    }
  }
}

/** Names of the models the server offers: OpenAI "/models", falling back to Ollama "/api/tags". */
async function listModels() {
  const apiUrl = (vscode.workspace.getConfiguration('internalLlm').get('apiUrl') || '').trim();
  if (!apiUrl) throw new Error('API URL is not set.');
  const base = new URL(apiUrl);
  const openAi = new URL(base);
  openAi.pathname = /\/chat\/completions\/?$/.test(base.pathname)
    ? base.pathname.replace(/\/chat\/completions\/?$/, '/models')
    : '/v1/models';

  let lastError;
  for (const url of [openAi, new URL('/api/tags', base)]) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const names = (data.data || data.models || []).map((m) => m.id || m.name).filter(Boolean);
      if (names.length) return [...new Set(names)].sort();
      throw new Error('the server returned no models');
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`Could not list models (${lastError.cause?.code || lastError.message})`);
}

module.exports = { callLlm, listModels, parseTextToolCalls, extractEmbeddedToolCalls };
