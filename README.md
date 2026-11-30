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
| `internalLlm.pace` | `instant`, `smooth` (default), `human` or `slow`: typing speed and pause between steps |
| `internalLlm.autoContinue` | Keep going when a reply says what it will do next but does not do it (default on) |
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

## Remote Ollama over SSH
Keep this running in a terminal on the machine where VS Code runs the extension:
```bash
ssh -N -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
  -L 11434:localhost:11434 v2team@192.168.8.97
```
- `-N` only forwards the port. The `ServerAlive` options make a dead tunnel exit instead of hanging.
- Check it: `curl http://localhost:11434/api/tags` lists the models on the remote server.
- The default `internalLlm.apiUrl` (`http://localhost:11434/v1/chat/completions`) already uses the tunnel.
- Set `internalLlm.model` to a name from that list. The model must support tool calling for file tools and MCP.

## Streaming and chat UI
- Replies appear as they are generated. If the server answers with plain JSON, the whole reply is shown at once.
- Your messages are on the right, the assistant (with tool cards and approvals) on the left.
- **Stop** cancels the request. Partial replies are kept in the saved context.
- Connection errors and 429/502/503/504 are retried (3 attempts) if no text has arrived yet.
- A stream that is silent for 2 minutes (10 minutes before the first data) or ends early is reported as an error.
- Stop gives up waiting on an MCP tool, but the MCP server may still finish the call.
- Tests: `node test/smoke.js`, `node test/stream.js`, `node test/ui.js`.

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
- `node test/e2e.js` runs a real chat against the model through the tunnel (VS Code mocked). Set `LLM_MODEL` to pick the model.

## Context compression
The full chat is kept on disk in `.llm-context/conversation.json`. Each request loads only what fits in `internalLlm.contextWindow` (default 4096 tokens):

| Part | What is sent |
|---|---|
| Recent turns | As many as fit (up to `maxHistoryMessages`). Older code blocks become one-line placeholders. |
| Summary | Older turns, summarized in the background after a reply. Sending a new message interrupts it. |
| Recall | Up to 3 older turns that match the question (BM25 keyword search, no extra model). |
| Memory, file tree, actions | Each has a token cap. Long memory keeps matching notes, then the newest. |
| Tool results | During a turn, older results are removed first, then history, then long text is cut. |

- Part of the window is reserved for the reply.
- Token counts are estimates. The chat header shows the estimate for each request.
- Recall matches words, not meaning: a question using different words may miss an old turn.
- `read_file` accepts `start_line` / `end_line` for large files.
- Larger window: raise it on the Ollama server (`OLLAMA_CONTEXT_LENGTH=8192`), check `context_length` in `/api/ps`, then set `internalLlm.contextWindow` to match. It needs more memory.
- Test: `node test/context.js`.

## Approval mode and no-rewrite behavior
- Picker in the chat panel: **Manual** asks before writes, commands and MCP tools. **Auto-write** creates and edits project files without asking. Commands, MCP tools and files under `.git`, `.vscode`, `.llm-context` still ask.
- If the model prints code instead of calling a tool, the extension saves that code (it does not ask the model again). This needs one clear file name and one matching, complete code block. Replacing an existing file this way always asks.
- If it cannot tell which file is meant, send `save it as <file name>`.
- A successful write cannot be repeated in the same turn. This replaces the old auto-retry described above.
- Test: `node test/loop.js`.

## Pace, talking while working, auto-continue
- **Pace picker** (next to Manual / Auto-write in the chat panel, or `internalLlm.pace`):

| Pace | Typing | Pause before each step |
|---|---|---|
| Instant | text appears as it arrives | none |
| Smooth (default) | steady and quick, about 120 characters/s | 0.25 s |
| Human | about 45 characters/s | 1.2 s |
| Slow | about 18 characters/s | 2.5 s |

  Typing is only a display effect: a tool card or approval box always appears after the text above it has been typed. The pause is real: Stop ends it, so you can cancel before the next action runs. Stop also shows all text at once.
- **It talks while it works:** the model is told to say one short sentence before each tool call. Everything it says stays in the chat and in the saved history.
- **Auto-continue:** if a reply says what it will do next ("Next, let's create the venv") but makes no tool call, the extension asks the model to carry on (up to 3 times per message, `internalLlm.autoContinue`). It does not do this for questions ("how do I..."), offers ("let me know if...") or replies that end with a question.
- **Tool calls written inside a reply** (a ```` ```json ```` block with `{"name": ..., "arguments": ...}` between sentences) are now run, and the JSON is cut out of the chat bubble. Not for questions, so examples in explanations are never run. Writes and commands still go through the normal Allow / Deny rules.
- **"continue"** (also "go on", "keep going", "next") alone means: carry out the next step of the plan from the last reply.
- Shell steps (folders, virtual environments, installs) belong to `run_command`. If the model tries `create_file` with empty content, the error tells it so.
- Tests: `node test/loop.js` (auto-continue, pace pauses, embedded calls), `node test/ui.js` (typing and ordering).

## Releasing (GitHub Actions)
`.github/workflows/release.yml` tests and builds the `.vsix` on pushes to `main`, on pull requests and on manual runs (download it from the run's **Artifacts**).
To publish a release, set `version` in `package.json`, commit, then:
```bash
git tag v0.2.0        # must match the version
git push origin main v0.2.0
```
Install: `code --install-extension internal-llm-assistant-<version>.vsix`
