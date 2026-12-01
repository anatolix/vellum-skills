---
name: codex-shim-provider
description: Install, configure, diagnose, and update a self-hosted Vellum chat provider backed by the Codex CLI and a ChatGPT subscription, with persistent per-chat threads, dynamic tools, SSE thinking and usage. Covers this OpenAI shim, not the separate Anthropic/Claude shim.
---

# Codex / ChatGPT as a Vellum chat provider

A separate sibling of `claude-code-shim-provider`. Use `scripts/server-v2.js`: one long-lived `codex app-server`, one persisted upstream thread per Vellum conversation, and OpenAI-compatible HTTP on **127.0.0.1:8321**. The bundled v1 `server.js` is a legacy fallback with different guarantees, not the normal deployment.

## Preserve the other provider

- Keep the `codex-chatgpt` connection, `codex-*` profiles, `codex-shim.service`, `~/codex-shim/` and port 8321 separate from Claude's equivalents. Inspect existing listeners/config before installation; do not overwrite a sibling provider or share its state directory.
- Do not alter or restart the Claude service, its code, MCP bridge or configuration. Packaging/updating this skill does not itself authorize deployment or merging the implementations.
- The optional Vellum patch edits a **shared** `retry.ts`. Review its diff and preserve other patches. It adds conversation headers and effort support for `openai-compatible`; it does not change the `anthropic` branch. Full effort pass-through also needs `patches/vellum-0.12.6-openai-compatible-effort.patch` (retry.ts set, adapter-factory ceiling, web profile editor) — see setup §5. Back up before changes and re-check sibling providers when applying it.
- Never publish ChatGPT auth files, session/rollout data, raw conversation exports, credentials or private runtime configuration. The history reference contains technical decisions only.

## Install and authenticate

Read [references/setup.md](references/setup.md) for the verified Linux x86-64, Bun-only installation, headless device auth, deployment, provider registration and quota-free smoke checks. Baseline: Codex **0.159.3**, Bun, Python 3 and user systemd; re-verify the app-server protocol when upgrading.

```bash
assistant skills add anatolix/vellum-skills/codex-shim-provider
```

Run setup commands from this skill's directory. Use live `/v1/models`, not a hard-coded model catalog. Login runs through `codex login --device-auth`; the user authenticates with OpenAI, not by sharing auth files in chat.

## Non-negotiable runtime invariants

- Reject missing `prompt_cache_key` / `X-Conversation-Id` with HTTP **400** before inference. No silent derived session key in normal operation. `SHIM_ALLOW_KEYLESS=1` exists for manual debugging only.
- Feed only unseen user/tool blocks; assistant history is not re-fed. Log and stream a replay warning only for **more than 8 unseen blocks** by default (`SHIM_MAX_FEED`). Previously seen history and retry replay do not count.
- Show start (fresh/from file), replacement, large-context (>8 fed, fresh AND existing threads), app-server exit, lost tool calls and errors as short red in-chat notices via `scripts/notice-transport.js` (fake failed `__shim_notice__` call; copy it beside `server-v2.js`). Read [references/shim-notices.md](references/shim-notices.md) before changing texts. A thread is not a newly spawned CLI: one app-server process can own many threads.
- Keep the JSON-RPC reader nonblocking. The **thread**, not an HTTP response, owns the dynamic-call queue: native exec can yield and issue more calls after the response closes. Persist RPC IDs + arguments + delivery state immediately; deliver undelivered calls on the next HTTP request; install its handler before answering real tool results. Never return `{}` for a detached call. Unknown/completed/replaced owners receive a valid `success:false` response. Do not resume a thread already live in app-server. RPC ID **0 is valid**. `/chats` reports live handlers, running threads and queued calls.
- Keep invisible Codex-native shell/unified-exec/multi-agent features off by default. Tools supplied by Vellum remain dynamic caller-owned tools. This package does **not** include a Codex MCP adapter; Claude's bridge is untouched.
- Request `summary: "detailed"` and the caller's effort on **each turn**; an effort the model does not advertise is a 400 `unsupported_effort` before inference (no guessing, no snapping). Forward real readable reasoning; otherwise emit the positive, valid `tokenUsage.last.reasoningOutputTokens` count as `reasoning_content` at the HTTP response boundary. Do not decode encrypted content, use lifetime totals, fabricate reasoning, duplicate a summary, or claim the counter is live.

Read [references/architecture.md](references/architecture.md) when changing code, session handling, tools, guards, retries, thinking or usage. Read [references/lessons-learned.md](references/lessons-learned.md) for the implementation history and boundaries to retain in a future unified project.

## Verify without spending model quota

```bash
python3 tests/test-reasoning.py
python3 tests/test-patch.py
python3 tests/test-late-tools.py
python3 tests/test-compaction-timeout.py
bun test scripts/
bash -n scripts/run.sh scripts/patch-vellum-retry.sh
```

Tests use a fake app-server on an ephemeral port and temporary state. They do not touch the deployed service or use a real model. Read [references/failure-modes.md](references/failure-modes.md) before escalating a hang, missing thinking, cache miss or restart problem. Inspect logs/exports before blaming the UI: emitted/persisted reasoning is not proof that a client rendered it.


## Native UI diagnostics (shims-ui-v1.0.0)

Install the sibling `shim-ui/` directory as the workspace plugin `plugins/shim-ui`, activate it through native plugin IPC, and set `SHIM_UI_SOCKET` on this shim. Requires Vellum 0.12.6 and `exportSourceIds: true` (wire v3 reply_id). Full setup, exclusions and rollback: `../shim-ui/README.md`.

Cached / Uncached / Out are per HTTP/model response, never whole-chat or whole multi-tool turn totals. History restoration is reported on first full-history feed. Warnings are 🔴 native cards; they are excluded by both OpenAI and Anthropic prompt serializers. Old synthetic notice tools are only stripped from historical input; no new fake tool, text warning, or diagnostic reasoning fallback is generated. `SHIM_NOTICE_FMT` and `SHIM_NOTICE_TEXT_INTERFACES` are obsolete. Non-rendering channels receive no text fallback. HTTP/SSE errors and genuine tool-result errors remain errors. Disable the old token-usage-card pilot.


#### Dec 1 compaction identity regression

Native compaction completion requires a bound, matching turn ID, never an
unbound/foreign/id-less `turn/completed`. Recheck current running/parked/handler
and session state **after** fork summarization; busy threads get summary only.
See `references/failure-modes.md` for the Dec 1 regression and isolated HTTP tests.
Commit/push is not deployment. Apply/restart only with explicit authorization.
