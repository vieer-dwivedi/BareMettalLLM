# Progress: VS Code Extension (Internal LLM chat + MCP + file tools + local context)

_Last updated: 2026-11-30_

## Goal
A Copilot-style VS Code extension that:
1. Has a chat window (sidebar webview) for an internal LLM (API URL set in settings)
2. Lets the LLM create/edit/read files and run commands (built-in tools, with Allow/Deny)
3. Connects to MCP servers (HTTP + stdio) and exposes their tools to the LLM
4. Saves conversation context in the workspace at `.llm-context/`
5. (Later) Microsoft login, currently **removed** by request

## Environment notes
- Project root: `/home/vieerdwivedi/Documents/vscodeextension`
- Node / npm: **not installed** on host. Docker is available, used `node:20-alpine` to syntax-check and test.
- Language: plain JavaScript, no build step, no npm dependencies

## Structure
- `package.json` manifest: activity-bar view, commands, settings
- `src/extension.js` activation, commands, MCP reload on settings change
- `src/chatView.js` webview provider + agent loop (LLM -> tool calls -> LLM) + approvals
- `src/llm.js` OpenAI-compatible call with `tools`
- `src/tools.js` built-in tools: read_file, list_directory, create_file, edit_file, run_command
- `src/mcp.js` minimal MCP client (Streamable HTTP + stdio), no SDK
- `src/context.js` save/load context in `.llm-context/conversation.json`
- `media/chat.js`, `media/chat.css`, `media/icon.svg` chat UI
- `test/smoke.js` mock-VS-Code test for tools + MCP HTTP client

## Checklist
- [x] Phase 1: API call + context storage, login removed
- [x] Chat window (sidebar webview, Copilot-style) with Stop button
- [x] Built-in file/command tools with workspace path restriction
- [x] Allow/Deny approval UI (`internalLlm.autoApprove` to bypass)
- [x] MCP client: HTTP (JSON + SSE responses) and stdio
- [x] MCP tools namespaced as `server__tool`, read-only hint skips approval
- [x] Removed old `Internal LLM: Ask` command
- [x] Syntax check of all JS + package.json (passed in Docker)
- [x] Smoke test passed: create/edit/read/list/run, outside-path blocked, MCP HTTP client
- [ ] Set real `internalLlm.apiUrl` in VS Code settings
- [ ] Manual test in VS Code (F5): UI, approvals, real LLM, real MCP server
- [ ] Verify stdio MCP with a real server (only HTTP tested so far)
- [ ] Package as .vsix (needs Node: `npx @vscode/vsce package`)
- [ ] Later: re-add Microsoft login

## Open items / risks
- The LLM API must support OpenAI-style function calling, otherwise tools won't work.
- No auth header sent to the LLM API yet.
- Webview UI not visually tested (needs real VS Code).
- Legacy SSE-only MCP transport is not supported.
- Context saves only user/assistant text; tool call details are not persisted.
- `run_command` runs in a normal shell: approval prompt is the only safeguard.

## Log
- 2026-11-30: Connected to PC via MCP. Folder was empty. Node not found.
- 2026-11-30: Phase 1 scaffold (login + ask command), then login removed by request.
- 2026-11-30: Phase 2: added chat view, tools, MCP client, README. Syntax check + smoke test passed via Docker.
- 2026-11-30: Next step is the user's: set apiUrl, press F5, try the chat.

## Phase 3: Local Ollama via Docker (done 2026-11-30)
- Hardware: i5-10210U (4C/8T), 22 GB RAM, Intel iGPU only (no NVIDIA) -> CPU-only inference
- Container `ollama` (ollama/ollama, v0.40.19) on 127.0.0.1:11434, restart unless-stopped, volume `ollama`
- Env: KEEP_ALIVE=30m, MAX_LOADED_MODELS=1, NUM_PARALLEL=1, CONTEXT_LENGTH=8192
- Model chosen: `llama3.2:3b` (~3.2 GB RAM, ~10 tok/s, valid tool calls)
- Rejected: `qwen2.5-coder:3b` (malformed tool JSON, removed); `qwen2.5:7b` works but heavier/slower (still in volume)
- Pre-existing models in volume: qwen2.5:7b, llama3.2:1b, llama3.2:3b
- Extension defaults changed: apiUrl -> http://localhost:11434/v1/chat/completions, model -> llama3.2:3b
- [ ] Manual end-to-end test in VS Code (F5) with Ollama
- 2026-11-30: Wrote internalLlm.* settings into user settings (~/.config/Code/User/settings.json): apiUrl=http://localhost:11434/v1/chat/completions, model=llama3.2:3b, autoApprove=false, mcpServers={}. Backup saved next to it as settings.json.bak-<timestamp>.

## Phase 4: Smarter assistant (2026-11-30)
Problem: llama3.2:3b called create_file with empty content, then pasted code in chat and claimed it wrote it.
- [x] create_file/edit_file reject empty or non-string args
- [x] Stricter system prompt (rules, relative paths, no template wording)
- [x] Auto-nudge when file-change intent but no write happened (max 2)
- [x] Honesty guard appended if model claims a change that did not happen
- [x] Project memory: `.llm-context/memory.md`, `remember` tool, "remember that..." handled by code
- [x] Rolling summary of old history + actions log + project tree injected into every request
- [x] New commands: open/clear project memory; setting internalLlm.temperature (0.2)
- [x] Relative paths shown in tool cards
- [x] Syntax check + smoke test pass
- [x] First e2e run (real Ollama): create file worked with real content (60 chars). Found memory/hallucination issues, then fixed them in code.
- [ ] Re-run of e2e after fixes SKIPPED by user. Memory short-circuit, edit flow and recall are untested.
- [ ] Manual test in VS Code (F5)

## Phase 5: Streaming, stability, chat UI (2026-11-30)
- [x] Streaming replies (SSE), with fallback for non-streaming JSON
- [x] Stop cancels the request, idle timeouts, safe retries, early stream end is reported
- [x] Partial reply and question saved on Stop/error; New chat during a reply is safe; running turn restored if the view is re-created
- [x] MCP: session re-init on 404, stdio pipe errors handled, reloads serialized
- [x] Chat UI: user right / agent left, animations, typing indicator, streaming cursor, auto-scroll, New chat button
- [x] Syntax check, smoke.js, stream.js (fake server), ui.js (fake DOM) passed
- [ ] Manual test in VS Code (F5): look and animations are not visually tested
- [ ] Test with the real remote model (SSH tunnel was not up)

## Phase 6: Docker Ollama removed
- Use remote Ollama via `ssh -N -L 11434:localhost:11434 v2team@192.168.8.97` (replaces Phase 3 local setup)
- Removed container `ollama-vk`. Docker volume `ollama` (models) and image `ollama/ollama` are still on disk.

## Phase 7: Model picker + context compression (2026-11-30)
- [x] Model dropdown beside Send (user confirmed it works)
- [x] src/compress.js: token budget, compaction, rolling summary (background), BM25 recall, in-turn fitting
- [x] Remote server loads qwen2.5-coder:7b with context_length 4096 (CPU); setting internalLlm.contextWindow added
- [x] Offline tests pass: smoke.js, stream.js, ui.js, context.js
- [ ] Context compression not yet tested with the real model

## Phase 8: Rewrite loop fix + approval picker (2026-11-30)
- Cause: reply with code only -> extension discarded it and asked the model to regenerate (twice)
- [x] Removed nudge/regenerate; src/recover.js saves the code already written
- [x] Repeat guard for tool calls; "/main.py" treated as project root file
- [x] Manual / Auto-write picker (internalLlm.approvalMode)
- [x] Offline tests pass, including test/loop.js
- [ ] User to confirm in VS Code with the real model

## Phase 9: Talks, continues, pace (2026-11-30)
Problem (user report): after `create_file main.py` the model said "Next, let's create the venv..." and printed the tool call as a ```json block inside the reply. Nothing ran, the turn ended, and typing "continue" only showed "Thinking".
Cause: text tool calls were only run when the whole reply was the call; a reply with prose + a fenced call was treated as plain text and the turn finished.
- [x] src/llm.js: `extractEmbeddedToolCalls` runs fenced tool calls found inside a reply (known tools only, max 3); the JSON is cut out of the bubble (stream_end with the prose, or stream_discard if nothing else was said). Off for questions ("how/what/why...").
- [x] Auto-continue: a reply that announces the next step ("Next, let's create...") without a tool call gets a nudge (max 3 per message, `internalLlm.autoContinue`). Only in "work" turns (tools were used, or a change request, or "continue"). Not for questions, offers ("let me know..."), replies ending in "?", cut-off replies, or replies with code blocks.
- [x] "continue" / "go on" / "keep going" / "next" alone is sent to the model as "Continue with the plan from your last reply..." (the chat still shows "continue").
- [x] Rules 8-9 in the system prompt: say one sentence before each tool call; use run_command for shell steps. create_file with empty content now says "use run_command" in its error.
- [x] Narration (what the assistant said between tool calls) is saved in the history together with the final reply.
- [x] Pace picker (`internalLlm.pace`: instant / smooth / human / slow): typewriter reveal in the webview (messages below a typing bubble wait, so order stays natural) + a real pause before each tool call and each auto-continue (0 / 0.25 / 1.2 / 2.5 s). Stop ends the pause and shows all text at once. Client default is instant until the extension sends the setting (keeps test/ui.js synchronous).
- [x] Tests: loop.js (embedded call, question guard, auto-continue, cap, offers, "continue", pace pauses, the reported reply), ui.js (typing, queue order, Stop, back to instant). All suites pass in Docker.
- [ ] Manual test in VS Code (F5) with the real model: typing feel at each pace, whether llama3.2:3b / qwen2.5-coder:7b follow rule 8 (talk before each tool call)
- [ ] Version still 0.2.0 (not bumped); bump `version` before tagging a release
