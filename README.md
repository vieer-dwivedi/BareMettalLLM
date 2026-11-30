# Internal LLM Assistant (VS Code extension)

A Copilot-style chat panel for your internal LLM, with file tools, MCP support, and context saved in `<project>/.llm-context/`. No login (for now).

## Run it
1. Open this folder in VS Code and press **F5** (a new Extension Development Host window opens).
2. In that window, open any project folder.
3. Open Settings (Ctrl+,), search "Internal LLM", and set **Api Url**.
4. Click the chat icon in the Activity Bar ("Internal LLM") and start chatting.
   Tip: drag the view to the Secondary Side Bar (right side) for a Copilot-like layout.

## What the assistant can do
Built-in tools (paths are limited to the open workspace):
- `read_file`, `list_directory` run automatically
- `create_file`, `edit_file`, `run_command` show an **Allow / Deny** box first

Set `internalLlm.autoApprove` to `true` to skip the prompts (only if you trust the model).

## MCP servers
Add them in Settings -> `internalLlm.mcpServers` (edit in settings.json):

```json
"internalLlm.mcpServers": {
  "pc": {
    "url": "https://your-host/mcp",
    "headers": { "Authorization": "Bearer <token>" }
  },
  "files": {
    "command": "npx",
    "args": ["-y", "some-mcp-server"],
    "env": {}
  }
}
```
- `url` = HTTP (Streamable HTTP) server, `command` = local stdio server.
- MCP tools also ask for Allow/Deny, unless the server marks them read-only.
- Use the refresh button in the chat title bar to reload MCP servers.

## Settings
| Setting | Purpose |
|---|---|
| `internalLlm.apiUrl` | Your LLM endpoint (OpenAI-compatible `/chat/completions`) |
| `internalLlm.model` | Model name |
| `internalLlm.maxHistoryMessages` | History sent per request |
| `internalLlm.systemPrompt` | System prompt |
| `internalLlm.autoApprove` | Run write/command/MCP tools without asking |
| `internalLlm.maxToolSteps` | Max tool rounds per message |
| `internalLlm.mcpServers` | MCP servers (see above) |

## Important: your LLM must support tool calling
The extension sends OpenAI-style `tools` and expects `tool_calls` back. If your internal model/API
does not support function calling, chat still works, but it cannot use file tools or MCP.

## Notes
- Saved context (user/assistant text only): `.llm-context/conversation.json` (auto-gitignored).
- Legacy SSE-only MCP servers are not supported (Streamable HTTP and stdio are).
- Smoke test: `node test/smoke.js` (needs Node; mocks VS Code).
- Requires VS Code 1.85+.

## Local Ollama (Docker) for testing
```bash
docker run -d --name ollama --restart unless-stopped -v ollama:/root/.ollama \
  -p 127.0.0.1:11434:11434 -e OLLAMA_KEEP_ALIVE=30m -e OLLAMA_MAX_LOADED_MODELS=1 \
  -e OLLAMA_NUM_PARALLEL=1 -e OLLAMA_CONTEXT_LENGTH=8192 ollama/ollama
docker exec ollama ollama pull llama3.2:3b
```
- Defaults in this extension already point to `http://localhost:11434/v1/chat/completions` and `llama3.2:3b`.
- `llama3.2:3b` returned valid tool calls and runs at about 10 tokens/sec on CPU. `qwen2.5-coder:3b` did NOT (malformed tool JSON).
- Manage: `docker stop ollama` / `docker start ollama` / `docker exec ollama ollama list`.

## Smarter behavior (v0.2)
- **Tool guards:** `create_file` rejects empty/non-string content, so the model must retry with real content.
- **Auto-retry:** if you ask to create/edit a file and the model only shows code in chat, the extension tells it to use the tools (up to 2 times).
- **Honesty guard:** if the model claims a file change that never happened, a note is appended.
- **Context it learns:**
  - `.llm-context/conversation.json` keeps the full history, actions taken, and a rolling summary of older messages.
  - `.llm-context/memory.md` holds lasting project notes. Say "remember that ..." (or "always ...", "from now on ...") and it is saved instantly. Notes are sent with every request.
  - Each request also includes your project file tree and recent actions.
- **Commands:** `Open project memory`, `Clear project memory`, `New chat` (keeps memory).
- **Setting:** `internalLlm.temperature` (default 0.2) for more reliable tool use.
- `node test/e2e.js` runs a real chat against Ollama (VS Code mocked); needs Docker `--network host`.
