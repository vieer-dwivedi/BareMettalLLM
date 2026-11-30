const vscode = require('vscode');

/**
 * Call an OpenAI-compatible chat endpoint (with optional tool calling).
 * No authentication for now.
 * @param {object[]} messages  chat messages (user/assistant/tool)
 * @param {object[]} tools     OpenAI "tools" definitions (may be empty)
 * @param {string} extraSystem extra text appended to the system prompt
 * @returns {Promise<{role:string, content:string|null, tool_calls?:object[]}>}
 */
async function callLlm(messages, tools, extraSystem) {
  const cfg = vscode.workspace.getConfiguration('internalLlm');
  const url = (cfg.get('apiUrl') || '').trim();
  const model = cfg.get('model');
  const systemPrompt = [cfg.get('systemPrompt'), extraSystem].filter(Boolean).join('\n\n');

  if (!url) {
    throw new Error('API URL is not set. Go to Settings and set "internalLlm.apiUrl".');
  }

  const body = {
    model,
    temperature: cfg.get('temperature', 0.2),
    // Guard against small models looping ("token repeat limit reached").
    frequency_penalty: 0.3,
    max_tokens: 2048,
    messages: [{ role: 'system', content: systemPrompt }, ...messages]
  };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  async function post(b) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
      signal: AbortSignal.timeout(600000)
    });
  }

  let res = await post(body);

  // The model got stuck repeating itself: retry once with more randomness and a stronger penalty.
  if (res.status === 500) {
    const errText = await res.clone().text().catch(() => '');
    if (/repeat limit|prediction aborted/i.test(errText)) {
      res = await post({ ...body, temperature: 0.7, frequency_penalty: 0.6, presence_penalty: 0.3 });
    }
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`LLM API error ${res.status}: ${text.slice(0, 500)}`);
  }

  const data = await res.json();
  const msg = data?.choices?.[0]?.message;
  if (msg) return msg;

  // Fallback for non-OpenAI shapes; adjust here if your internal API differs.
  const text = data?.content ?? data?.response;
  if (typeof text === 'string') return { role: 'assistant', content: text };

  throw new Error('Unexpected LLM response shape: ' + JSON.stringify(data).slice(0, 500));
}

module.exports = { callLlm };
