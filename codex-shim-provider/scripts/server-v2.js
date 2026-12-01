#!/usr/bin/env bun
// codex-shim v2 — OpenAI-compatible chat/completions proxy over `codex app-server`
// (long-lived JSON-RPC process, the same protocol the VS Code extension uses).
//
// vs v1 (codex exec): real token streaming, reasoning summary deltas live,
// native dynamic tools (no TOOL_CALL text contract), model list via model/list,
// threads stay loaded in the server (no per-turn process spawn).
//
// Env:
//   SHIM_PORT        (default 8321)
//   CODEX_BIN        (default ~/.local/bin/codex)
//   CODEX_WORKDIR    (default ~/codex-shim/workdir)
//   SHIM_SESSIONS_DIR(default ~/codex-shim/sessions) — key→threadId state
//   SHIM_MODELS      (comma list override; default from model/list)
//   SHIM_SANDBOX     read-only (default) | workspace-write | danger-full-access
//   SHIM_SAFE_MODEL_CATALOG (default ~/codex-shim/native-safe-model-catalog.json)
//   SHIM_DEBUG=1     verbose logging

import { createCompactionLock, nativeCompactionSkipReason, startTurnWithRetry } from "./compaction-turn.js";
import { spawn } from "bun";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "fs";
import { join } from "path";
import { NoticeTransport, noticeText, noticeFrame, isCompactionRequest } from "./notice-transport.js";
import { promptForSession, foreignReplyText, assistantContent } from "./history-rehydration.js";
import { codexThreadConfig, codexResumeParams } from "./thread-config.js";
import { createSseWriter } from "./sse-writer.js";
import { recordCodexUsage, pendingCodexUsage, codexUsageChunk, acknowledgeCodexUsage } from "./usage-accounting.js";
import { pendingToolCalls, parkToolCall, markToolsDelivered, toolFailure } from "./parked-tools.js";
import { prepareNativeSafeModelCatalog, failClosedApprovalResponse } from "./native-tool-policy.js";
import { attachSourceIds, replyIdOf, SourceIdMap, NULL_SOURCE_ID_MAP, describeClasses, assistantBlocksOf, idCoverage, describeMissing, describeReconcile } from "./source-id-map.js";
const noticeTransport = new NoticeTransport({source: "codex-shim"});
const threadOwners = new Map();

const PORT = Number(process.env.SHIM_PORT || 8321);
const HOME = process.env.HOME;
const CODEX_BIN = process.env.CODEX_BIN || join(HOME, ".local/bin/codex");
const WORKDIR = process.env.CODEX_WORKDIR || join(HOME, "codex-shim/workdir");
const SESS_DIR = process.env.SHIM_SESSIONS_DIR || join(HOME, "codex-shim/sessions");
const SANDBOX = process.env.SHIM_SANDBOX || "read-only";
const CODEX_HOME = process.env.SHIM_CODEX_HOME || join(HOME, ".codex");
const SAFE_MODEL_CATALOG = process.env.SHIM_SAFE_MODEL_CATALOG || join(HOME, "codex-shim/native-safe-model-catalog.json");
const DEBUG = !!process.env.SHIM_DEBUG;

mkdirSync(SESS_DIR, { recursive: true });
mkdirSync(WORKDIR, { recursive: true });
prepareNativeSafeModelCatalog({
  sourcePath: join(CODEX_HOME, "models_cache.json"),
  targetPath: SAFE_MODEL_CATALOG,
});

const sha1 = s => createHash("sha1").update(s).digest("hex");
const log = (...a) => console.log(new Date().toISOString(), ...a);
const dbg = (...a) => DEBUG && log(...a);

// ---------- app-server client ----------
class AppServer {
  constructor() { this.proc = null; this.idc = 0; this.pending = new Map(); this.onServerRequest = null; this.onNotification = null; this.modelList = []; }
  start() {
    log("[appserver] starting", CODEX_BIN, `(sandbox=${SANDBOX}, safe-model-catalog=${SAFE_MODEL_CATALOG})`);
    this.proc = spawn({ cmd: [CODEX_BIN, "-c", `model_catalog_json=${JSON.stringify(SAFE_MODEL_CATALOG)}`, "app-server"], stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, CODEX_HOME } });
    this.readLoop();
    this.proc.exited.then(code => {
      log("[appserver] exited", code, "— failing pending and restarting");
      for (const [, p] of this.pending) p.rej(new Error("app-server died"));
      this.onExit?.(code);
      this.pending.clear();
      setTimeout(() => this.start(), 2000);
    });
    new Response(this.proc.stderr).text().then(t => t && dbg("[appserver stderr]", t.slice(-2000)));
  }
  async readLoop() {
    const reader = this.proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id != null && m.method) {
          // server-initiated request — handle async, NEVER block the read loop
          // (parked tool calls return a never-resolving promise on purpose)
          Promise.resolve().then(() => this.onServerRequest?.(m))
            .then(result => this.respond(m.id, result))
            .catch(e => this.proc.stdin.write(JSON.stringify({ id: m.id, error: { code: -32000, message: String(e) } }) + "\n"));
        } else if (m.id != null) {
          const p = this.pending.get(m.id);
          if (p) { this.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message || JSON.stringify(m.error))) : p.res(m.result); }
        } else if (m.method) {
          this.onNotification?.(m.method, m.params || {});
        }
      }
    }
  }
  respond(id, result) { this.proc.stdin.write(JSON.stringify({ id, result }) + "\n"); }
  request(method, params) {
    const id = ++this.idc;
    this.proc.stdin.write(JSON.stringify({ method, id, params }) + "\n");
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async init() {
    await this.request("initialize", { clientInfo: { name: "codex-shim", version: "2.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false } });
    try {
      const sl0 = await this.request("skills/list", {});
      const found = [];
      const walk = o => { if (!o) return; if (Array.isArray(o)) return o.forEach(walk);
        if (typeof o === "object") { if (o.name && (o.path || o.enabled !== undefined)) found.push({ name: o.name, path: o.path || null });
          Object.values(o).forEach(walk); } };
      walk(sl0);
      for (const sk of found) {
        try { await this.request("skills/config/write", { ...(sk.path ? { path: sk.path } : { name: sk.name }), enabled: false }); }
        catch (e) { log("[skills] disable", sk.name, "failed:", String(e).slice(0, 120)); }
      }
      if (found.length) log(`[skills] disabled ${found.length} codex skill(s): ${found.map(x => x.name).join(",")}`);
    } catch (e) { log("[skills] list/disable skipped:", String(e).slice(0, 120)); }
    try {
      const r = await this.request("model/list", {});
      const arr = r?.data || r?.models || r?.items || [];
      this.modelList = arr.filter(m => !m.hidden).map(m => m.id || m.model || m.slug).filter(Boolean);
      this.modelEfforts = Object.fromEntries(arr.map(m => [m.id || m.model || m.slug,
        (m.supportedReasoningEfforts || []).map(e => e.reasoningEffort || e).filter(Boolean)]));
      log("[appserver] models:", this.modelList.join(",") || "(none reported)");
    } catch (e) { log("[appserver] model/list failed:", String(e)); }
  }
}

const srv = new AppServer();
srv.start();
(async () => { for (let i = 0; i < 10; i++) { try { await srv.init(); break; } catch (e) { log("[appserver] init retry", i, String(e).slice(0, 120)); await new Promise(r => setTimeout(r, 1500)); } } })();

// per-thread handler registry (multiple concurrent conversations)
const threadHandlers = new Map(); // threadId -> { notif(method,p), request(m) }
const liveThreads = new Set();    // threads loaded in the current app-server process
const compactLocks = new Map();   // threadId -> completion guard; timeout never unlocks it
const compactMs = (name, fallback) => {
  const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : fallback;
};
const COMPACT_WAIT_MS = compactMs("SHIM_COMPACT_WAIT_MS", 200000);
const COMPACT_SOFT_MS = compactMs("SHIM_COMPACT_SOFT_MS", 180000);
const COMPACT_INTERRUPT_MS = compactMs("SHIM_COMPACT_INTERRUPT_MS", 600000);
async function awaitCompactLock(threadId, tag) {
  const p = compactLocks.get(threadId); if (!p) return;
  const t0 = Date.now(); log(`[compact] ${tag} turn waits for native compaction`);
  await p.wait(COMPACT_WAIT_MS);
  log(`[compact] ${tag} wait over after ${Date.now() - t0}ms`);
}
srv.onExit = code => {
  for (const lock of [...compactLocks.values()]) lock.fail(`app-server exited (${code})`);
  for (const [tid, owner] of threadOwners) {
    noticeTransport.queue(owner.key, noticeText("codex-shim", "CLI завершён", `${owner.model}; код=${code}`));
    threadHandlers.get(tid)?.notif("turn/completed", {turn:{status:"failed",error:{message:`app-server exited (${code})`}}});
  }
  liveThreads.clear(); threadOwners.clear();
};
srv.onNotification = (method, p) => {
  // Retain the previous user-turn identity even after its terminal event.
  const eventOwner = threadOwners.get(p.threadId);
  if (!compactLocks.has(p.threadId) && eventOwner && !eventOwner.retired && p.turn?.id &&
      (method === "turn/started" || method === "turn/completed")) eventOwner.lastTurnId = p.turn.id;
  if (method === "thread/tokenUsage/updated") {
    const owner = threadOwners.get(p.threadId);
    if (owner?.state && !owner.retired && recordCodexUsage(owner.state, p.tokenUsage, p.turnId)) persistState(owner.key, owner.state);
  }
  const compact = p.threadId && compactLocks.get(p.threadId);
  if (compact) { compact.onNotification(method, p); return; }
  const h = p.threadId && threadHandlers.get(p.threadId);
  if (h) h.notif(method, p);
  else if (method === "turn/completed") {
    const owner = threadOwners.get(p.threadId);
    if (owner) owner.running = false;
  }
};
srv.onServerRequest = async m => {
  if (compactLocks.has(m.params?.threadId)) {
    if (m.method === "currentTime/read") return { currentTimeAt: Math.floor(Date.now() / 1000) };
    if (m.method === "item/tool/call") return { contentItems: [{ type: "inputText", text: "Tools are disabled during compaction." }], success: false };
    return failClosedApprovalResponse(m.method) ?? {};
  }
  const h = m.params?.threadId && threadHandlers.get(m.params.threadId);
  if (h) return h.request(m);
  if (m.method === "currentTime/read") return { currentTimeAt: Math.floor(Date.now() / 1000) };
  if (m.method === "item/tool/call") {
    const owner = threadOwners.get(m.params?.threadId);
    if (owner?.state && owner.running && !owner.retired) return parkDynamicCall(owner, m);
    const warning = noticeText("codex-shim", "Вызов инструмента отклонён", `${m.params?.tool || "?"}; нет живого владельца треда`);
    if (owner?.key) noticeTransport.queue(owner.key, warning);
    log(`[guard] ⚠ tool call for thread with NO live owner (thread=${m.params?.threadId}) — refused`);
    return toolFailure("The upstream turn no longer has a live caller. This tool was not executed.");
  }
  else dbg("[unhandled server request]", m.method);
  return {};
};

function parkDynamicCall(owner, m) {
  if (!owner.running || owner.retired) return toolFailure("The upstream turn is completed or replaced. This tool was not executed.");
  if (isVolatileTool(m.params.tool) && !owner.allToolNames.includes(m.params.tool)) {
    log(`[tool] ${m.params.tool} unavailable for the current client — not queued`);
    return toolFailure(`Tool ${m.params.tool} is not available on the current device. Continue without it.`);
  }
  const callId = parkToolCall(owner.state, m, "call_" + Math.random().toString(36).slice(2));
  persistState(owner.key, owner.state);
  log(`[tool] queued ${m.params.tool} call=${callId} detached=${!threadHandlers.has(owner.state.threadId)}`);
  // The original RPC stays pending until Vellum returns a real result.
  return new Promise(() => {});
}

function models() {
  if (process.env.SHIM_MODELS) return process.env.SHIM_MODELS.split(",").map(s => s.trim()).filter(Boolean);
  return srv.modelList.length ? srv.modelList : ["gpt-5.5"];
}

// ---------- per-chat state ----------
function sessPath(key) { return join(SESS_DIR, sha1(key) + ".json"); }
function loadState(key) { try { return JSON.parse(readFileSync(sessPath(key), "utf8")); } catch { return null; } }
function saveState(key, st) { writeFileSync(sessPath(key), JSON.stringify(st)); }
// Vellum row id <-> block hash per chat: one SQLite file next to the session JSON, kept open
// for the process lifetime. A failure to open degrades that chat to hash-only matching.
const idMaps = new Map();
function openIdMap(key) {
  let m = idMaps.get(key);
  if (!m) {
    try { m = new SourceIdMap(join(SESS_DIR, sha1(key) + ".ids.sqlite")); }
    catch (e) { log(`[ids] open failed key=${key.slice(0, 12)}, hash-only: ${e.message}`); m = NULL_SOURCE_ID_MAP; }
    idMaps.set(key, m);
  }
  return m;
}

// router-oneuse-<uuid> keys come from shim-router for Vellum internal call sites:
// one logical task per key. State lives ONLY in memory (never in SESS_DIR, so one-use
// threads never show in /chats monitoring), the thread is dropped right after its turn
// completes, and an idle reaper sweeps tasks abandoned mid tool round trip.
const ONEUSE_RE = /^router-oneuse-/;
const oneUseStates = new Map(); // key -> state (memory only)
const ONEUSE_IDLE_MS = Number(process.env.SHIM_ONEUSE_IDLE_MS ?? 15 * 60e3);
function persistState(key, st) {
  if (!key || !st) return;
  if (ONEUSE_RE.test(key)) { st.lastUsedAt = Date.now(); oneUseStates.set(key, st); return; }
  saveState(key, st);
}
function destroyOneUseState(key, st, reason) {
  oneUseStates.delete(key);
  if (!st?.threadId) return;
  liveThreads.delete(st.threadId);
  threadHandlers.delete(st.threadId);
  threadOwners.delete(st.threadId);
  // The app-server process is shared by all chats, so it cannot be killed per request.
  // thread/delete is the protocol-level equivalent: the one-use thread is actually
  // released upstream instead of merely disappearing from our maps.
  void srv.request("thread/delete", { threadId: st.threadId })
    .then(() => log(`[oneuse] ${reason}: thread deleted ${st.threadId}`))
    .catch(e => log(`[oneuse] ${reason}: thread/delete failed ${String(e).slice(0, 160)}`));
}
setInterval(() => {
  for (const [k, st] of oneUseStates) {
    if (Date.now() - (st.lastUsedAt ?? 0) > ONEUSE_IDLE_MS) {
      destroyOneUseState(k, st, "idle reaped");
    }
  }
}, 60_000);

// system prompt (no tools contract — tools are native now)
function systemText(messages) {
  return (messages || []).filter(m => m.role === "system" || m.role === "developer")
    .map(m => typeof m.content === "string" ? m.content : (m.content || []).map(p => p.text || "").join("\n"))
    .join("\n\n");
}

// `idMap` given: assistant rows another model produced while this thread was parked (model switch)
// are included as kind "assistant" text blocks — the thread never saw them (see
// SourceIdMap.isForeignAssistant). Own replies, compaction summaries and empty rows stay out.
function blocksOf(messages, idMap = null) {
  const out = [];
  for (const m of messages || []) {
    if (m.role === "assistant" && idMap) {
      const content = assistantContent(m.content);
      const text = typeof content === "string" ? content : (content || []).map(p => (p && p.type === "text" ? p.text : "")).join("\n");
      const calls = m.tool_calls || [];
      if (!text.trim() && !calls.length) continue;
      if (/^\s*<context_summary>/.test(text)) continue;
      const probe = { kind: "assistant", id: calls.map(c => `${c.id || ""}:${c.function?.name || ""}`).join(","), text: foreignReplyText(text, calls), sourceIds: m._sourceIds || null };
      if (idMap.isForeignAssistant(probe, blockHash(probe))) out.push({ ...probe, foreign: true });
    } else if (m.role === "user") {
      const c = typeof m.content === "string" ? m.content : (m.content || []).map(p => p.type === "text" ? p.text : "").join("\n");
      if (c.trim()) out.push({ kind: "user", text: c, sourceIds: m._sourceIds || null });
    } else if (m.role === "tool") {
      const c = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      out.push({ kind: "tool", id: m.tool_call_id || "", text: c, sourceIds: m._sourceIds || null });
    }
  }
  return out;
}
const blockHash = b => sha1(b.kind + ":" + b.id + ":" + b.text);
// When rewritten history is detected, dump the skipped blocks (full new text + what the
// thread had at that position: hash/len/head/tail) so the cause of the rewrite can be
// analysed later. One JSON per event + index.jsonl summary.
const HE_DIR = process.env.SHIM_HISTEDIT_DIR || join(HOME, "codex-shim/history-edits");
const blockMeta = b => ({ len: b.text.length, head: b.text.slice(0, 300), tail: b.text.slice(-200) });
function dumpHistoryEdit(tag, info, blocks, hashes, skippedIdx, lastSeen, prevSent, prevMeta) {
  try {
    mkdirSync(HE_DIR, { recursive: true });
    const at = new Date().toISOString();
    const rec = { at, ...info, blocks: blocks.length, prevBlocks: prevSent.length, aligned: blocks.length === prevSent.length, lastSeen,
      skipped: skippedIdx.map(i => { const b = blocks[i], ph = prevSent[i] ?? null; return { index: i, kind: b.kind || b.role, id: b.id || null, hash: hashes[i].slice(0, 12), len: b.text.length, text: b.text,
        prevAtIndex: ph ? { hash: ph.slice(0, 12), ...(prevMeta[ph] || {}) } : null }; }) };
    const stamp = at.replace(/[:.]/g, "-") + "-" + tag;
    writeFileSync(join(HE_DIR, stamp + ".json"), JSON.stringify(rec, null, 1));
    const kinds = rec.skipped.map(s => s.kind + "#" + s.index + (s.prevAtIndex?.len != null ? `(${s.prevAtIndex.len}->${s.len})` : "(?)")).join(",");
    writeFileSync(join(HE_DIR, "index.jsonl"), JSON.stringify({ at, ...info, skipped: skippedIdx.length, chars: rec.skipped.reduce((n, s) => n + s.len, 0), aligned: rec.aligned, kinds, file: stamp + ".json" }) + "\n", { flag: "a" });
    log(`[guard] HISTORY-EDIT dump ${stamp}.json ${kinds}`);
  } catch (e) { log("[guard] history-edit dump failed", String(e).slice(0, 120)); }
}

// Client-dependent tools (platform/host-proxy tools that Vellum adds or removes depending on
// which device is connected: request_system_permission, ask_question, host_*) must NOT change
// the thread fingerprint — a phone<->laptop switch would otherwise kill the codex thread and
// re-feed the whole history (Oct 4: 224 blocks / 268K chars for one flip). They are still
// offered to the thread (union of this request + every volatile tool seen before), and a call
// to one the current request lacks is answered with an error instead of being parked.
const VOLATILE_TOOLS = new Set((process.env.SHIM_VOLATILE_TOOLS || "request_system_permission,ask_question").split(",").map(x => x.trim()).filter(Boolean));
const isVolatileTool = n => VOLATILE_TOOLS.has(n) || /^host_/.test(n || "");
const stableToolNames = tools => (tools || []).map(t => t.function?.name).filter(n => !isVolatileTool(n));
const toolsHash = tools => sha1(JSON.stringify(stableToolNames(tools)));
const legacyToolsHash = tools => sha1(JSON.stringify((tools || []).map(t => t.function?.name))); // pre-Oct-4 fingerprint, for one-time state migration
const VOLATILE_FILE = join(SESS_DIR, "volatile-tools.json");
function rememberVolatileTools(tools) {
  let seen = {}; try { seen = JSON.parse(readFileSync(VOLATILE_FILE, "utf8")); } catch {}
  let changed = false;
  for (const t of tools || []) { const n = t.function?.name; if (isVolatileTool(n) && !seen[n]) { seen[n] = t; changed = true; } }
  if (changed) { try { writeFileSync(VOLATILE_FILE, JSON.stringify(seen)); } catch (e) { log("[tools] volatile save failed", String(e).slice(0, 100)); } }
  return seen;
}
// What exactly broke the fingerprint: short text for the red notice + full record on disk.
const FP_DIR = process.env.SHIM_FP_DIR || join(HOME, "codex-shim/fp-changes");
function fpDiff(prev, sys, names, key) {
  const parts = [], rec = { at: new Date().toISOString(), key: key.slice(0, 12), thread: prev.threadId, sent: (prev.sent || []).length };
  const old = prev.toolNames;
  if (!old) parts.push("старая сессия без данных о промпте/инструментах");
  else {
    const add = names.filter(n => !old.includes(n)), del = old.filter(n => !names.includes(n));
    const lst = (sign, a) => sign + a.slice(0, 2).join(" " + sign) + (a.length > 2 ? ` +ещё ${a.length - 2}` : "");
    if (add.length || del.length) {
      parts.push(`инструменты ${old.length}→${names.length}` + (del.length ? " " + lst("−", del) : "") + (add.length ? " " + lst("+", add) : ""));
    } else if (JSON.stringify(old) !== JSON.stringify(names)) parts.push("порядок инструментов");
    rec.toolsAdded = add; rec.toolsRemoved = del;
  }
  if (typeof prev.sys === "string" && prev.sys !== sys) {
    const a = prev.sys.split("\n"), b = sys.split("\n");
    let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
    const d = sys.length - prev.sys.length;
    parts.push(`промпт ${d >= 0 ? "+" : ""}${d} симв., строка ${i + 1}`);
    rec.sysLenOld = prev.sys.length; rec.sysLenNew = sys.length; rec.firstDiffLine = i + 1;
    rec.oldLine = (a[i] ?? "").slice(0, 300); rec.newLine = (b[i] ?? "").slice(0, 300);
  }
  try {
    mkdirSync(FP_DIR, { recursive: true });
    const stamp = rec.at.replace(/[:.]/g, "-") + "-" + rec.key;
    if (typeof prev.sys === "string" && prev.sys !== sys) {
      writeFileSync(join(FP_DIR, stamp + ".old.txt"), prev.sys); writeFileSync(join(FP_DIR, stamp + ".new.txt"), sys);
      rec.files = stamp + ".{old,new}.txt";
    }
    writeFileSync(join(FP_DIR, "changes.jsonl"), JSON.stringify(rec) + "\n", { flag: "a" });
  } catch (e) { log("[fp] record failed", String(e).slice(0, 120)); }
  log(`[fp] ${JSON.stringify(rec)}`);
  return parts.join("; ") || "настройки изменились";
}

// ---------- compaction ----------
// The fork's model sometimes anchors <tail_start> on codex's own injected messages
// (<environment_context>), which Vellum's history does not contain. Validate the marker against
// the user blocks Vellum sent; if it resolves to nothing, substitute the second-to-last real
// user turn (timestamp from its <turn_context>, preview = text after the injected tags).
function blockPreview(text) {
  let t = text;
  while (t.startsWith("<") && t.includes("</")) { const m = t.match(/<\/[a-zA-Z_][\w-]*>\s*\n?/); if (!m || m.index === undefined) break; t = t.slice(m.index + m[0].length).trimStart(); }
  return t.slice(0, 120);
}
// Vellum's parser is a plain indexOf/regex scan for <compaction_result>/<summary>/<key_state>/<tail_start>.
// A summary that *talks about* those tags derails it (a literal "<tail_start" inside the text wins the
// regex -> empty attrs -> "unparseable response"). The model wrote the whole block, so re-parse it
// structurally (real <tail_start is the LAST one, real </summary> is the last one before it), neuter
// tag-like literals inside the bodies and rebuild.
const RESULT_TAG_RE = /<(\/?)(compaction_result|summary|key_state|tail_start|retained_images?)\b/gi;
const neuterResultTags = t => String(t ?? "").replace(RESULT_TAG_RE, "\u2039$1$2");
function sanitizeCompactionResult(text) {
  const o = text.indexOf("<compaction_result>"); if (o < 0) return { text, changed: false };
  const c = text.lastIndexOf("</compaction_result>");
  const inner = text.slice(o + "<compaction_result>".length, c > o ? c : undefined);
  const tailIdx = inner.lastIndexOf("<tail_start"); if (tailIdx < 0) return { text, changed: false };
  const sumOpen = inner.indexOf("<summary>"); if (sumOpen < 0) return { text, changed: false };
  const ksOpen = inner.lastIndexOf("<key_state>", tailIdx);
  const sumClose = inner.lastIndexOf("</summary>", ksOpen > sumOpen ? ksOpen : tailIdx); if (sumClose <= sumOpen) return { text, changed: false };
  const summary = inner.slice(sumOpen + "<summary>".length, sumClose).trim();
  let keyState = "";
  if (ksOpen > sumClose) { const ksClose = inner.lastIndexOf("</key_state>", tailIdx); if (ksClose > ksOpen) keyState = inner.slice(ksOpen + "<key_state>".length, ksClose).trim(); }
  const tailSeg = inner.slice(tailIdx).replace(/<\/compaction_result>[\s\S]*$/, "").trim();
  const rebuilt = `<compaction_result>\n<summary>\n${neuterResultTags(summary)}\n</summary>\n\n<key_state>\n${neuterResultTags(keyState)}\n</key_state>\n\n${tailSeg}\n</compaction_result>`;
  return { text: rebuilt, changed: rebuilt !== text, neutered: RESULT_TAG_RE.test(summary + keyState) };
}
const COMPACT_DUMP_DIR = `${process.env.HOME}/codex-shim/compact-dumps`;
function dumpCompaction(tag, text) {
  try { mkdirSync(COMPACT_DUMP_DIR, { recursive: true }); writeFileSync(`${COMPACT_DUMP_DIR}/${new Date().toISOString().replace(/[:.]/g, "-")}-${tag}.txt`, text); } catch {}
}
// Timestamp of a user message exactly the way Vellum's extractTurnContextTimestamp() sees it:
// `current_time:` inside the <turn_context> block, nothing else. Empty when the message has none
// ("/compact" slash commands, <system_notice> wrappers, tool-result-only turns).
function turnContextTime(text) {
  const i = text.indexOf("<turn_context>"); if (i < 0) return "";
  const e = text.indexOf("</turn_context>", i);
  const m = /current_time:\s*([^\n]+)/.exec(text.slice(i, e > 0 ? e : undefined));
  return m ? m[1].trim() : "";
}
function fixTailStart(text, blocks) {
  const users = blocks.filter(b => b.kind === "user"); users.pop(); // the instruction itself
  const m = /<tail_start[\s\S]*?timestamp="([^"]*)"[\s\S]*?preview="([^"]*)"[\s\S]*?\/>/.exec(text);
  if (!m) return { text, fixed: false };
  const ts = m[1].trim(), pv = m[2].trim().replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
  const resolves = (ts && users.some(b => turnContextTime(b.text) === ts || b.text.includes(ts))) || (pv && blocks.some(b => blockPreview(b.text).startsWith(pv.slice(0, 40))));
  if (resolves) return { text, fixed: false };
  // Only messages with a <turn_context> resolve unambiguously on Vellum's side (see claude-shim).
  const dated = users.filter(b => turnContextTime(b.text));
  const tb = dated[dated.length - 2] ?? dated[dated.length - 1] ?? users[users.length - 2] ?? users[users.length - 1];
  if (!tb) return { text, fixed: false };
  const nts = turnContextTime(tb.text).replace(/"/g, "'");
  const npv = blockPreview(tb.text).slice(0, 60).replace(/\s+/g, " ").replace(/"/g, "'");
  return { text: text.replace(m[0], `<tail_start\n  timestamp="${nts}"\n  preview="${npv}" />`), fixed: true, was: `${ts || "-"} / ${pv.slice(0, 40) || "-"}` };
}
// Vellum asks the chat's own model to summarise the history (<compaction_instructions> as the
// trailing user message, tool_choice=none, expects <compaction_result>). Feeding that into the
// live thread would leave a "summarise yourself" turn in its history forever. Instead:
//   1) thread/fork the live thread (server-side copy, cached), run the instruction there,
//      stream the model's <compaction_result> back to Vellum, delete the fork;
//   2) thread/compact/start on the live thread so codex's own context shrinks too.
// Nothing is fed to the live thread and no block is marked seen. Vellum then replaces its
// history head with the summary; the rewritten tail is re-identified by tail match.
async function handleCompaction({ req, key, model, blocks, lastUserBlock, effort, id }) {
  const tag = key.slice(0, 12);
  const state = ONEUSE_RE.test(key) ? (oneUseStates.get(key) ?? null) : loadState(key);
  if (!state || !lastUserBlock) { log(`[compact] ${tag} REJECTED: no thread for this chat yet`); return jsonResp({ error: { message: "codex-shim: nothing to compact — no thread for this chat yet", type: "invalid_request_error", code: "no_thread" } }, 409); }
  // Fork the summary even for a busy thread. This initial observation is only
  // diagnostic; native eligibility MUST be checked again after the slow fork.
  const parkedNow = Object.keys(state.parked || {}).length;
  if (parkedNow) log(`[compact] ${tag} tool call in flight (${parkedNow}) — native eligibility will be rechecked after summary`);
  if (compactLocks.has(state.threadId)) { log(`[compact] ${tag} REJECTED: compaction already running`); return jsonResp({ error: { message: "codex-shim: compaction already in progress", type: "invalid_request_error", code: "busy" } }, 409); }
  if (!liveThreads.has(state.threadId)) {
    try { await srv.request("thread/resume", codexResumeParams(state.threadId, { sandbox: SANDBOX })); liveThreads.add(state.threadId); }
    catch (e) { log(`[compact] ${tag} resume failed: ${String(e).slice(0, 120)}`); return jsonResp({ error: { message: "codex-shim: thread could not be resumed for compaction", type: "server_error" } }, 503); }
  }
  log(`[compact] ${tag} thread=${state.threadId} model=${model} instruction=${lastUserBlock.text.length} chars blocks=${blocks.length}`);
  const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
  let res;
  const stream = new ReadableStream({ async start(controller) {
    res = createSseWriter(controller);
    const ka = setInterval(() => res.write(": keepalive\n\n"), 15000);
    const usageState = {};
    const timeFn = async m => (m.method === "currentTime/read" ? { currentTimeAt: Math.floor(Date.now() / 1000) } : {});
    try {
      // 1) side summary in a fork
      const fork = await srv.request("thread/fork", { threadId: state.threadId });
      const fid = fork.thread.id; liveThreads.add(fid);
      let text = "", done = false, turnError = null;
      threadHandlers.set(fid, {
        notif: (method, p) => {
          if (method === "item/agentMessage/delta") text += p.delta || "";
          else if (method === "thread/tokenUsage/updated") recordCodexUsage(usageState, p.tokenUsage, p.turnId);
          else if (method === "turn/completed") { done = true; if (p.turn?.status === "failed" || p.turn?.error) turnError = p.turn?.error?.message || JSON.stringify(p.turn?.error || "turn failed"); }
        },
        request: async m => {
          if (m.method === "item/tool/call") { log(`[compact] ${tag} fork tried tool ${m.params?.tool} — refused`); return { contentItems: [{ type: "inputText", text: "Tools are disabled during compaction. Answer in text only, in the requested format." }], success: false }; }
          return timeFn(m);
        },
      });
      const f0 = Date.now();
      await srv.request("turn/start", { threadId: fid, input: [{ type: "text", text: lastUserBlock.text, text_elements: [] }], summary: "concise", ...(effort ? { effort: String(effort) } : {}) });
      const deadline = Date.now() + 240000;
      while (!done && Date.now() < deadline) await new Promise(r => setTimeout(r, 150));
      threadHandlers.delete(fid); liveThreads.delete(fid);
      try { await srv.request("thread/delete", { threadId: fid }); } catch (e) { log(`[compact] ${tag} fork delete failed: ${String(e).slice(0, 100)}`); }
      if (!done) throw new Error("fork summary timed out");
      if (turnError) throw new Error(turnError);
      const ok = text.includes("<compaction_result>");
      if (ok) {
        const sz = sanitizeCompactionResult(text); if (sz.changed) { text = sz.text; if (sz.neutered) log(`[compact] ${tag} summary contained result-tag literals — neutered`); }
        const fx = fixTailStart(text, blocks); if (fx.fixed) { log(`[compact] ${tag} tail_start did not resolve (${fx.was}) — substituted second-to-last user turn`); text = fx.text; }
        dumpCompaction(tag, text);
      }
      const usage = pendingCodexUsage(usageState);
      log(`[compact] ${tag} fork summary ${text.length} chars in ${Date.now() - f0}ms valid=${ok} in=${usage.input} cached=${usage.cached} out=${usage.output}`);
      // Register before closing the summary stream: the very next HTTP request
      // must see the lock even when native compaction takes longer than its wait budget.
      const tid = state.threadId;
      const latest = ONEUSE_RE.test(key) ? oneUseStates.get(key) : loadState(key);
      const currentOwner = threadOwners.get(tid);
      const currentState = latest?.threadId === tid && currentOwner?.state && !currentOwner.retired
        ? currentOwner.state : latest;
      const skipReason = nativeCompactionSkipReason({ threadId: tid, state: currentState,
        owner: currentOwner, hasHandler: threadHandlers.has(tid), hasLock: compactLocks.has(tid) });
      if (ok && !skipReason) {
        const lock = createCompactionLock({ threadId: tid,
          excludedTurnIds: [currentOwner?.lastTurnId],
          request: (method, params) => srv.request(method, params),
          softTimeoutMs: COMPACT_SOFT_MS, interruptAfterMs: COMPACT_INTERRUPT_MS,
          log: message => log(`[compact] ${tag} ${message}`),
          onFinish: ({ compacted, failed, elapsedMs }) => {
            if (compactLocks.get(tid) !== lock) return;
            compactLocks.delete(tid);
            log(`[compact] ${tag} native compaction ${compacted ? "done" : "FAILED: " + failed} in ${elapsedMs}ms`);
            let st = (ONEUSE_RE.test(key) ? oneUseStates.get(key) : loadState(key)) || state;
            if (st.threadId !== tid) { log(`[compact] ${tag} old-thread completion ignored (session replaced)`); return; }
            // handleChat reuses the live owner's state, not necessarily this disk
            // snapshot. Update that same object or a later request loses the notice.
            const owner = threadOwners.get(tid);
            if (owner?.state && !owner.retired) { st = owner.state; owner.running = false; }
            if (compacted) { st.compactedAt = Date.now(); st.compactions = (st.compactions || 0) + 1; }
            st.pendingCompactNotice = `${model}; summary ${text.length} симв.; тред ${compacted ? "сжат" : "НЕ сжат"} за ${Math.round(elapsedMs / 1000)} с`;
            persistState(key, st);
          },
        });
        compactLocks.set(tid, lock);
        lock.start();
      } else if (ok) {
        log(`[compact] ${tag} summary only; native compaction skipped after fork: ${skipReason}`);
        // Never persist the pre-fork snapshot: it can erase a newly parked tool
        // or resurrect a replaced session. A concurrent compact owns its notice.
        if (currentState?.threadId === tid && !currentOwner?.retired && !compactLocks.has(tid)) {
          currentState.pendingCompactNotice = `${model}; summary ${text.length} симв.; тред НЕ сжат (${skipReason})`;
          persistState(key, currentState);
        }
      }
      sse(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", content: text } }] });
      sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      const chunk = codexUsageChunk(usage);
      if (chunk) sse(res, { ...base, choices: [], usage: chunk });
      res.write("data: [DONE]\n\n");
      res.close();
    } catch (e) {
      log(`[compact] ${tag} ERROR ${String(e).slice(0, 200)}`);
      sse(res, { error: { message: "codex-shim compaction failed: " + String(e), type: "server_error" } });
      res.write("data: [DONE]\n\n");
    } finally { clearInterval(ka); res.close(); }
  }, cancel() { res?.cancel(); } });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" } });
}

// ---------- HTTP ----------
function sse(res, obj) { return res.write(`data: ${JSON.stringify(obj)}\n\n`); }
const cid = () => "chatcmpl-" + Math.random().toString(36).slice(2);
function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

async function handleChat(req) {
  const body = await req.json();
  const model = body.model || models()[0];
  const messages = body.messages || [];
  const tools = body.tools || null;
  const id = cid();
  const t0 = Date.now();

  const sys = systemText(messages);
  const fingerprint = sha1(sys + "|" + toolsHash(tools));
  const legacyFingerprint = sha1(sys + "|" + legacyToolsHash(tools));
  const allToolNames = (tools || []).map(t => t.function?.name);
  const toolNames = stableToolNames(tools); // fingerprint/diff basis — volatile tools excluded
  const knownVolatile = rememberVolatileTools(tools);
  attachSourceIds(messages, body._vellum);
  const replyId = replyIdOf(body._vellum); // Vellum row the reply of THIS request will live in (v3)
  let blocks = blocksOf(messages); // user/tool only until the id map is open (key needed first)
  const assistantBlocks = assistantBlocksOf(messages); // id tracking; fed only when foreign (blocksOf with idMap)
  const coverage = idCoverage(messages);

  // Session key: explicit prompt_cache_key → X-Conversation-Id header (local Vellum
  // patch in providers/retry.ts). NO silent fallback: a keyless request would mean a
  // fresh thread + full history replay on every call and unanswerable parked tool
  // calls (the Oct 1 quota burn). Fail fast instead. SHIM_ALLOW_KEYLESS=1 re-enables
  // a derived key (first user block hash) for manual debugging only.
  const headerKey = req.headers.get("x-conversation-id") || null;
  const firstUser = blocks.find(b => b.kind === "user");
  const derivedKey = process.env.SHIM_ALLOW_KEYLESS && firstUser ? "derived-" + sha1(fingerprint + "|" + firstUser.text) : null;
  const keySrc = body.prompt_cache_key ? "body" : headerKey ? "header" : derivedKey ? "derived" : "-";
  const key = body.prompt_cache_key || headerKey || derivedKey;
  log(`[req] model=${model} key=${key ? key.slice(0, 12) : "-"}(${keySrc}) msgs=${messages.length} blocks=${blocks.length} tools=${tools ? tools.length : 0} tc=${typeof body.tool_choice === "string" ? body.tool_choice : body.tool_choice?.type ?? "-"} site=${req.headers.get("x-call-site") || "-"}`);
  if (!key) {
    log("[req] REJECTED: no session key (prompt_cache_key / X-Conversation-Id). Is the Vellum retry.ts patch applied + daemon restarted?");
    return jsonResp({ error: { message: "codex-shim: no session key. Send prompt_cache_key or X-Conversation-Id header (Vellum: apply skills/codex-shim-provider/scripts/patch-vellum-retry.sh and restart the daemon). Refusing to run keyless: it would replay the whole history per request and burn quota.", type: "invalid_request_error", code: "missing_session_key" } }, 400);
  }

  // Effort: validate, never guess. An explicit value must be one the model advertises
  // (model/list.supportedReasoningEfforts); otherwise 400 before any inference.
  const KNOWN_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
  const requestedEffort = body.reasoning_effort ?? body.reasoning?.effort ?? null;
  const supportedEfforts = (srv.modelEfforts || {})[model];
  const allowedEfforts = supportedEfforts && supportedEfforts.length ? supportedEfforts : KNOWN_EFFORTS;
  if (requestedEffort !== null && (typeof requestedEffort !== "string" || !allowedEfforts.includes(requestedEffort))) {
    log(`[req] REJECTED: effort ${JSON.stringify(requestedEffort)} not supported by ${model} (allowed: ${allowedEfforts.join(",")})`);
    return jsonResp({ error: { message: `codex-shim: effort ${JSON.stringify(requestedEffort)} is not supported by model ${model}; allowed: ${allowedEfforts.join(", ")}`, type: "invalid_request_error", code: "unsupported_effort" } }, 400);
  }
  const effort = requestedEffort ?? process.env.SHIM_DEFAULT_EFFORT ?? "high";

  // --- Vellum's compaction (summary) call: never a normal turn. Marked by X-Call-Site (local
  // retry.ts patch) or recognisable by tool_choice=none + the <compaction_instructions> block.
  const callSite = req.headers.get("x-call-site") || null;
  const lastUserBlock = [...blocks].reverse().find(b => b.kind === "user") || null;
  const toolChoice = typeof body.tool_choice === "string" ? body.tool_choice : body.tool_choice?.type;
  // X-Call-Site arrives as "mainAgent" even here (COMPACTION_CALL_SITE=mainAgent in compactor.ts) and tool_choice is
  // omitted for some models (gpt-6.1-sol) — the instruction block opening the trailing user message is the marker.
  if (isCompactionRequest(req, body)) {
    log(`[compact] detected operation=${req.headers.get("x-shim-operation") || "instruction"} site=${callSite || "-"} tool_choice=${toolChoice ?? "-"}`);
    return handleCompaction({ req, key, model, blocks, lastUserBlock, effort, id });
  }

  const oneUse = ONEUSE_RE.test(key);
  const idMap = oneUse ? NULL_SOURCE_ID_MAP : openIdMap(key);
  blocks = blocksOf(messages, idMap); // + another model's assistant rows, rendered as text
  let state = oneUse ? (oneUseStates.get(key) ?? null) : key ? loadState(key) : null;
  // Reuse the canonical live state: detached tool calls can arrive during an
  // asynchronous thread/resume or request setup. Never overwrite them with a stale disk copy.
  const liveOwner = state && threadOwners.get(state.threadId);
  if (liveOwner?.state && !liveOwner.retired) state = liveOwner.state;
  // One-time migration: sessions fingerprinted before volatile tools were excluded. Match on the
  // legacy hash and re-key silently instead of invalidating every live chat after this deploy.
  if (state && state.model === model && state.fingerprint !== fingerprint && state.fingerprint === legacyFingerprint) {
    log(`[fp] migrated legacy fingerprint key=${key.slice(0, 12)} ${String(state.fingerprint).slice(0, 8)} -> ${fingerprint.slice(0, 8)}`);
    state.fingerprint = fingerprint; state.toolNames = toolNames; persistState(key, state);
  }
  let prevState = null, invalidReason = null;
  // Dry run (X-Shim-Dry-Run: 1, see below) classifies against the stored thread even when the
  // replayed body has a different system prompt / tool set — the mismatch is reported, not acted on.
  const dryRun = /^(1|true|ids)$/i.test(req.headers.get("x-shim-dry-run") || "");
  const fpMismatch = !!state && (state.model !== model || state.fingerprint !== fingerprint);
  if (state && fpMismatch && !dryRun) {
    prevState = state;
    invalidReason = [
      state.model !== model ? `model ${state.model} -> ${model}` : null,
      state.fingerprint !== fingerprint ? `fingerprint ${String(state.fingerprint).slice(0, 8)} -> ${fingerprint.slice(0, 8)}` : null,
    ].filter(Boolean).join("; ");
    state = null;
  }

  // blocks the thread hasn't seen yet. Unseen blocks positioned BEFORE the last seen block are
  // not new input — Vellum rewrote old history (reload after idle, compaction summary, /clean,
  // memory re-injection). The thread already saw the originals, so feeding them again would
  // duplicate history inside the model's context (Oct 4: 36 blocks / 59K chars re-fed). They
  // are skipped (and marked seen below); only the tail after the last seen block is fed.
  // Exception: a tool result for a call this thread still has parked is always delivered.
  let toFeed = blocks, skipped = [];
  let idCls = null; // per-block id classification (null: fresh thread, nothing to compare)
  // Persistent thread without Vellum ids: profile lacks `exportSourceIds` (or the Vellum patch
  // is not live) — history is matched by text hash only. Surfaced loudly so it gets fixed.
  let pendingNoIdsNotice = false;
  if (state) {
    const seen = new Set(state.sent);
    const hashes = blocks.map(blockHash);
    // Vellum row ids (body._vellum, local patch 8): a block whose ids this thread already fed is
    // seen even when its rendering changed (compaction stripped injections, a card came or went,
    // a real edit). A result for a still-parked tool call is always delivered regardless.
    idCls = idMap.classifyAll(blocks, hashes);
    idCls.forEach((c, i) => {
      if (c !== "seen" && c !== "rewritten") return;
      if (blocks[i].kind === "tool" && state.parked && state.parked[blocks[i].id]) return;
      seen.add(hashes[i]);
    });
    const idSummary = describeClasses(idCls);
    if (idSummary) log(`[ids] key=${key.slice(0, 12)} ${idSummary}`);
    if (!oneUse) {
      // safety net: results recorded without an item id inherit it from their own dynamicToolCall
      try { const rec = idMap.reconcileEmpty({ fromCall: true }); if (rec) log(`[ids] key=${key.slice(0, 12)} safety net ran: ${describeReconcile(rec)}`); }
      catch (e) { log(`[ids] key=${key.slice(0, 12)} safety net failed: ${e.message}`); }
    }
    // the warning card only when the count of id-less messages went up, not on every request
    const missingGrew = !oneUse && idMap.missingGrew(coverage.missing);
    if (!oneUse && coverage.missing) { if (missingGrew) pendingNoIdsNotice = coverage; log(`[ids] key=${key.slice(0, 12)} MISSING ids: ${coverage.summary}; ${describeMissing(coverage)}`); }
    let lastSeen = -1;
    for (let i = 0; i < blocks.length; i++) if (seen.has(hashes[i])) lastSeen = i;
    // A block whose hash changed but whose last 200 chars match a block this thread already
    // received is the same block with rewritten injections (Vellum strips <memory>/<channel_
    // capabilities>/... from the kept tail on compaction) — count it as seen wherever it sits.
    const tailIndex = new Map();
    for (const [h, m] of Object.entries(state.meta || {})) if (m && m.len >= 300 && m.tail) tailIndex.set(m.tail, h);
    const seenNow = blocks.map((b, i) => idCls?.[i] !== "new" && (seen.has(hashes[i]) || ((!idCls || idCls[i] === "unknown") && b.text.length >= 300 && tailIndex.has(b.text.slice(-200)))));
    lastSeen = -1; for (let i = 0; i < blocks.length; i++) if (seenNow[i]) lastSeen = i;
    toFeed = []; const skippedIdx = []; let tailMatched = 0;
    blocks.forEach((b, i) => {
      if (idCls?.[i] !== "new" && seen.has(hashes[i])) return;
      const parkedTool = b.kind === "tool" && state.parked && state.parked[b.id];
      if (parkedTool || idCls?.[i] === "new") { toFeed.push(b); return; }
      if (seenNow[i]) { tailMatched++; skipped.push(b); skippedIdx.push(i); return; }
      if (i < lastSeen) { skipped.push(b); skippedIdx.push(i); } else toFeed.push(b);
    });
    if (tailMatched) log(`[guard] ${tailMatched} rewritten block(s) re-identified by tail match key=${key.slice(0, 12)}`);
    if (skipped.length) {
      log(`[guard] HISTORY-EDIT key=${key.slice(0, 12)} ${skipped.length} unseen block(s) before last seen #${lastSeen} (~${skipped.reduce((n, b) => n + b.text.length, 0)} chars) — rewritten history, NOT fed; tail=${toFeed.length}`);
      dumpHistoryEdit(key.slice(0, 12), { key: key.slice(0, 12), thread: state.threadId, model: state.model }, blocks, hashes, skippedIdx, lastSeen, state.sent || [], state.meta || {});
    }
  }

  // Dry run (header X-Shim-Dry-Run: 1): report the feed decision per block and stop — nothing is
  // fed, marked or persisted. Lets a diagnostic replay a chat's history and see what the shim
  // would consider already sent (by id / by hash) versus new.
  if (dryRun) {
    const feedSet = new Set(toFeed), skipSet = new Set(skipped);
    const report = blocks.map((b, i) => ({
      index: i, kind: b.kind, id: b.id || null, source_ids: b.sourceIds || null, len: b.text.length,
      id_class: idCls ? idCls[i] : "fresh", decision: feedSet.has(b) ? "feed" : skipSet.has(b) ? "skip-rewritten-history" : "already-fed",
      head: b.text.replace(/\s+/g, " ").slice(0, 60),
    }));
    log(`[ids] DRY RUN key=${key.slice(0, 12)} thread=${state?.threadId || "none"} blocks=${blocks.length} feed=${toFeed.length}`);
    return jsonResp({ dry_run: true, key, thread: state?.threadId || null, fresh: !state, fingerprint_match: !fpMismatch, sent_hashes: state?.sent?.length ?? 0, blocks: report,
      assistant_rows: assistantBlocks.map(b => ({ source_ids: b.sourceIds || null, tracked: b.sourceIds ? idMap.classify(b, blockHash(b)) : "unknown" })) });
  }

  // guard: many UNSEEN blocks at once == probable full-history replay (the Oct 1 quota
  // burn). Counts only blocks the thread has never seen (assistant blocks are never
  // fed; retry replays below don't re-trigger this).
  const feedCount = toFeed.length;
  const feedChars = toFeed.reduce((n, b) => n + b.text.length, 0);
  const foreignFed = toFeed.filter(b => b.foreign);
  if (foreignFed.length) log(`[sess] key=${key.slice(0, 12)} foreign assistant rows fed as text: ${foreignFed.length} (~${foreignFed.reduce((n, b) => n + b.text.length, 0)} chars) ids=${foreignFed.map(b => (b.sourceIds || [])[0] || "?").join(",")}`);
  const MAX_FEED = Number(process.env.SHIM_MAX_FEED || 8);
  if (feedCount > MAX_FEED) {
    log(`[guard] ⚠ REPLAY-SUSPECT key=${key.slice(0, 12)} feeding ${feedCount} unseen blocks (~${feedChars} chars) at once (limit ${MAX_FEED}) newThread=${!state} model=${model} — full-history replay?`);
  }

  // tool results pending from a previous request?
  let toolResults = toFeed.filter(b => b.kind === "tool");
  const isPromptBlock = b => b.kind === "user" || b.kind === "assistant"; // assistant here == foreign (blocksOf)
  let userBlocks = toFeed.filter(isPromptBlock);
  if (!userBlocks.length && !toolResults.length && !pendingToolCalls(state).length) {
    // Everything was already fed but the caller asks again: the previous answer
    // was lost (shim/app-server restart mid-turn, client retry, dropped stream).
    // Replay the trailing unanswered block(s) as a new turn instead of 400-ing.
    const lastUserIdx = blocks.map(b => b.kind).lastIndexOf("user");
    const tail = blocks.slice(lastUserIdx >= 0 ? lastUserIdx : 0);
    const tailTools = tail.filter(b => b.kind === "tool");
    const stillParked = tailTools.length && tailTools.every(b => state && state.parked && state.parked[b.id]);
    if (stillParked) { toolResults = tailTools; userBlocks = []; }
    else if (tailTools.length) {
      // parked call is gone (app-server restart) → hand the results over as plain text
      toolResults = []; userBlocks = [{ kind: "user", text: "Tool results (replayed after restart):\n" + tailTools.map(b => b.text).join("\n\n") }];
    } else { toolResults = []; userBlocks = tail.filter(isPromptBlock); }
    log(`[req] retry: nothing unseen, replaying last ${stillParked ? "tool results (parked)" : tailTools.length ? "tool results as text" : "user block"}`);
    if (!userBlocks.length && !toolResults.length) {
      return jsonResp({ error: { message: "nothing new to feed", type: "invalid_request_error" } }, 400);
    }
  }
  const prompt = promptForSession(messages, userBlocks.map(b => b.text).join("\n\n"), !state);
  if (!state) log(`[history] ${key.slice(0, 12)} fresh rehydration messages=${messages.length} chars=${prompt.length} summary=${messages.some(m => m.role === "assistant" && JSON.stringify(m.content ?? "").includes("<context_summary>"))}`);

  const headers = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" };
  const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
  let res;

  const stream = new ReadableStream({
    cancel() { res?.cancel(); },
    async start(controller) {
      res = createSseWriter(controller);
      const fail = msg => {
        sse(res, { error: { message: String(msg), type: "server_error", ...(msg?.code ? { code: msg.code } : {}) } });
        res.write("data: [DONE]\n\n"); res.close();
      };
      const noticed = new Set();
      const notice = (event, detail) => {
        const txt = noticeText("codex-shim", event, detail);
        if (noticed.has(txt)) return;
        noticed.add(txt); log(`[guard] ${txt}`); res.write(noticeFrame(txt));
      };
      try {
        if (feedCount > MAX_FEED) notice("Большая история загружена", `${model}; ${feedCount} блоков; ~${Math.round(feedChars / 1000)}K симв.`);
        if (foreignFed.length) notice("Ответы другой модели", `${model}; ${foreignFed.length} блоков переданы текстом`);
        // --- ensure thread ---
        if (!state) {
          log(`[guard] NEW THREAD key=${key.slice(0, 12)} reason=${invalidReason ? "state invalidated: " + invalidReason : "no prior state"} feed=${feedCount} blocks (~${feedChars} chars) sys=${sys.length} chars tools=${tools ? tools.length : 0}`);
          if (prevState) log(`[guard] DIFF prev: thread=${prevState.threadId} model=${prevState.model} sent=${(prevState.sent || []).length} blocks fp=${String(prevState.fingerprint).slice(0, 8)}`);
          if (prevState) notice("Сессия заменена", [prevState.model !== model ? `${prevState.model} → ${model}` : null, prevState.fingerprint !== fingerprint ? fpDiff(prevState, sys, toolNames, key) : null].filter(Boolean).join("; "));
          if (prevState) {
            const retired = threadOwners.get(prevState.threadId);
            if (retired) retired.retired = true;
          }
          const toDyn = t => ({ type: "function", name: t.function.name,
            description: t.function.description || "", inputSchema: t.function.parameters || { type: "object" } });
          // offer every volatile tool ever seen, not just this request's — the thread can't gain tools later
          const extraVolatile = Object.values(knownVolatile).filter(t => t?.function?.name && !allToolNames.includes(t.function.name));
          const dynTools = [...(tools || []), ...extraVolatile].map(toDyn);
          if (extraVolatile.length) log(`[tools] offering ${extraVolatile.length} volatile tool(s) absent from this request: ${extraVolatile.map(t => t.function.name).join(",")}`);
          const r = await srv.request("thread/start", {
            model, cwd: WORKDIR, approvalPolicy: "never", sandbox: SANDBOX,
            baseInstructions: sys || undefined,
            // Disable codex's INVISIBLE native tools: shell/unified_exec run inside
            // app-server (we see nothing, only the rollout file shows them) and
            // multi_agent spawns sub-agents silently. With them off the model uses the
            // caller's dynamic tools (Vellum `bash` etc.) which we park + log.
            // SHIM_NATIVE_TOOLS=1 can re-enable shell tools, but native agents stay disabled.
            config: { ...codexThreadConfig(), model_reasoning_summary: "detailed", show_raw_agent_reasoning: true },
            dynamicTools: dynTools.length ? dynTools : undefined,
            ephemeral: key ? undefined : true,
          });
          const threadId = r.thread.id;
          liveThreads.add(threadId);
          if (!oneUse) threadOwners.set(threadId, {key, model});
          notice("Старт", `${model}; с нуля`);
          const restoredMessages = messages.filter(m => ["user", "assistant", "tool"].includes(m.role));
          if (restoredMessages.length > 1) notice("История загружена", `${model}; ${restoredMessages.length} сообщений`);
          state = { threadId, sent: [], model, fingerprint, parked: {}, sys, toolNames };
          if (prevState?.usageAccounting) {
            const previousUsage = prevState.usageAccounting;
            // Carry only undelivered usage; the old thread's total is NOT the
            // baseline of the new thread. Retired notifications cannot overwrite it.
            state.usageAccounting = { total: null, pending: { ...previousUsage.pending },
              reasoningKnown: previousUsage.reasoningKnown, fallback: null };
          }
          idMap.reset(); // fresh thread: nothing has been fed to it yet
          persistState(key, state);
          log("[guard] thread started:", threadId, "model:", model);
        } else if (!liveThreads.has(state.threadId)) {
          // thread not loaded in this app-server process (we restarted) — reload from disk
          log(`[guard] RESUME thread=${state.threadId} key=${key.slice(0, 12)} alreadyFed=${(state.sent || []).length} new=${feedCount} (${userBlocks.length} user + ${toolResults.length} tool) parked=${Object.keys(state.parked || {}).length}`);

          try {
            await srv.request("thread/resume", codexResumeParams(state.threadId, { sandbox: SANDBOX }));
            liveThreads.add(state.threadId);
            if (!oneUse) threadOwners.set(state.threadId, {key, model});
            notice("Старт", `${model}; из файла; видено=${state.sent?.length || 0}`);
            if (Object.keys(state.parked || {}).length) notice("Потеря tool call", `${Object.keys(state.parked).length}`);
            state.parked = {}; // rpc ids died with the old process
          } catch (e) {
            log("[sess] resume failed, fresh thread:", String(e).slice(0, 120));
            try { unlinkSync(sessPath(key)); } catch {}
            notice("Восстановление не удалось", `${model}; повторите запрос`);
            return fail("thread lost after restart, please retry");
          }
        }

        if (compactLocks.has(state.threadId)) {
          const keepalive = setInterval(() => res.write(": compaction in progress\n\n"), 15000);
          try { await awaitCompactLock(state.threadId, key.slice(0, 12)); }
          finally { clearInterval(keepalive); }
          const fresh = loadState(key);
          if (fresh?.threadId === state.threadId) {
            for (const k of ["pendingCompactNotice", "compactedAt", "compactions"]) {
              if (fresh[k] !== undefined) state[k] = fresh[k];
            }
          }
          if (!liveThreads.has(state.threadId)) return fail("Codex restarted during compaction; please retry");
        }
        const owner = { key, model, state, allToolNames, running: true, retired: false,
          lastTurnId: threadOwners.get(state.threadId)?.lastTurnId };
        threadOwners.set(state.threadId, owner);
        if (state.pendingCompactNotice) { notice("Компакция", state.pendingCompactNotice); delete state.pendingCompactNotice; persistState(key, state); }
        else if (skipped.length) notice("Не отправлено", `${model}; ${skipped.length} старых блоков (~${Math.round(skipped.reduce((n, b) => n + b.text.length, 0) / 1000)}K симв.): история переписана, тред видел исходники`);
        if (pendingNoIdsNotice) {
          if (pendingNoIdsNotice.none) notice("⛔ Нет ID сообщений", `${model}; профиль без exportSourceIds или патч Vellum не активен — история сверяется только по хэшу`);
          else notice("⚠ Часть сообщений без ID", `${model}; без ID ${pendingNoIdsNotice.summary} — они сверяются по хэшу`);
        }
        if (feedCount > MAX_FEED) notice("Большой контекст", `${model}; +${feedCount} блоков; видено=${blocks.length-feedCount}/${blocks.length}`);
        // --- run turn (handlers FIRST — answering a parked call resumes the turn immediately) ---
        let parkedCalls = []; // snapshots from the session queue, not a request-local inbox
        let usage = pendingCodexUsage(state);
        let agentBuf = "";
        let done = false, turnError = null;
        let userItemRecorded = false; // patch 9b: user rows paired once per turn
        // turn telemetry: explains post-hoc where the time went ("what was ChatGPT doing")
        const tTurn = Date.now();
        const elapsed = () => "+" + ((Date.now() - tTurn) / 1000).toFixed(1) + "s";
        let sawReasoning = false, sawText = false, reasoningChars = 0, summaryBuf = "";
        let hasReadableReasoning = false;
        const streamedReasoningItems = new Set();
        const emitReasoning = (text, itemId) => {
          if (typeof text !== "string" || !text) return;
          if (text.trim()) {
            hasReadableReasoning = true;
            if (itemId) streamedReasoningItems.add(itemId);
          }
          if (!sawReasoning) { sawReasoning = true; log(`[turn] ${elapsed()} first reasoning`); }
          reasoningChars += text.length;
          sse(res, { ...base, choices: [{ index: 0, delta: { reasoning_content: text } }] });
        };

        threadHandlers.set(state.threadId, {
          notif: (method, p) => {
            dbg("[notif]", method, method === "item/agentMessage/delta" ? "" : JSON.stringify(p).slice(0, 150));
            if (method === "item/agentMessage/delta") {
              if (!sawText) { sawText = true; log(`[turn] ${elapsed()} first text`); }
              agentBuf += p.delta;
              if (!tools) sse(res, { ...base, choices: [{ index: 0, delta: { content: p.delta } }] });
            } else if (method === "item/reasoning/summaryTextDelta") {
              summaryBuf += p.delta || "";
              emitReasoning(p.delta, p.itemId);
            } else if (method === "item/reasoning/textDelta") {
              // Only forward text actually exposed by the model, never encrypted_content.
              emitReasoning(p.delta, p.itemId);
            } else if (method === "item/reasoning/summaryPartAdded") {
              if (summaryBuf.trim()) log(`[turn] ${elapsed()} summary: ${summaryBuf.trim().slice(0, 120)}`);
              summaryBuf = "";
              sse(res, { ...base, choices: [{ index: 0, delta: { reasoning_content: "\n\n" } }] });
            } else if ((method === "item/started" || method === "item/completed") && p.item?.type === "userMessage" && p.item.id) {
              // patch 9b: the fed user blocks' Codex-side id is the userMessage item
              if (!userItemRecorded) { userItemRecorded = true; try { idMap.recordUserFed(userBlocks, p.item.id, state.threadId); } catch (e) { log(`[ids] record user failed: ${e.message}`); } }
            } else if (method === "item/completed" && p.item?.type === "agentMessage") {
              // patch 9: the reply text's Codex item id, keyed by the Vellum row reserved for it
              if (replyId) { try { idMap.recordCli(replyId, p.item.id || "", "reply", { part: null, session: state.threadId }); } catch (e) { log(`[ids] record reply failed: ${e.message}`); } }
            } else if (method === "item/completed" && p.item?.type === "reasoning") {
              // Some transports deliver only a final item, without summary deltas.
              // Don't duplicate a summary/raw text that was already streamed.
              if (p.item.id ? !streamedReasoningItems.has(p.item.id) : !hasReadableReasoning) {
                const textOf = parts => (Array.isArray(parts) ? parts : [])
                  .filter(text => typeof text === "string").join("\n\n");
                const summary = textOf(p.item.summary);
                emitReasoning(summary.trim() ? summary : textOf(p.item.content), p.item.id);
              }
            } else if (method === "thread/tokenUsage/updated") {
              // The global observer has already persisted this notification,
              // including any steps that arrived between HTTP handlers.
              usage = pendingCodexUsage(state);
            } else if (method === "turn/completed") {
              done = true;
              owner.running = false;
              // no userMessage item seen this turn: at least pin the user blocks to the turn id
              if (!userItemRecorded && userBlocks.length && p.turn?.id) { userItemRecorded = true; try { idMap.recordUserFed(userBlocks, `turn:${p.turn.id}`, state.threadId); } catch (e) { log(`[ids] record user failed: ${e.message}`); } }
              log(`[turn] ${elapsed()} completed status=${p.turn?.status || "?"} reasoning=${reasoningChars}ch reasoningTokens=${usage.reasoning ?? "?"} text=${agentBuf.length}ch`);
              if (p.turn?.status === "failed" || p.turn?.error) turnError = p.turn?.error?.message || JSON.stringify(p.turn?.error || "turn failed");
            }
          },
          request: async m => {
            if (m.method === "item/tool/call") {
              return parkDynamicCall(owner, m);
            }
            if (m.method === "currentTime/read") return { currentTimeAt: Math.floor(Date.now() / 1000) };
            const deniedApproval = failClosedApprovalResponse(m.method);
            if (deniedApproval !== undefined) {
              log("[approval denied]", m.method);
              return deniedApproval;
            }
            return {};
          },
        });

        // Client-dependent tools may have been queued while the old device was
        // connected. Fail them explicitly if this request cannot execute them.
        for (const call of pendingToolCalls(state)) {
          if (!isVolatileTool(call.name) || allToolNames.includes(call.name)) continue;
          const parked = state.parked[call.callId];
          srv.respond(parked.rpcId, toolFailure(`Tool ${call.name} is unavailable on the current device; it was not executed.`));
          delete state.parked[call.callId];
          persistState(key, state);
        }

        // --- answer parked tool calls, if any (resumes the paused turn) ---
        if (Object.keys(state.parked || {}).length && toolResults.length) {
          for (const tr of toolResults) {
            const parked = state.parked[tr.id];
            if (parked) {
              log(`[tool] answering parked rpcId=${parked.rpcId} name=${parked.name}`);
              srv.respond(parked.rpcId, { contentItems: [{ type: "inputText", text: tr.text }], success: true });
              try { idMap.recordResultFed(tr.sourceIds, tr.id, parked.cliId || ""); /* result lives inside the same dynamicToolCall item */ } catch (e) { log(`[ids] record tool result failed: ${e.message}`); }
              delete state.parked[tr.id];
            }
          }
          persistState(key, state);
        }

        if (prompt.trim()) {
          // effort: Vellum sends OpenAI-style reasoning_effort (or reasoning.effort); summary:
          // reasoning summaries must be requested per turn or codex emits empty reasoning items.
          log(`[effort] model=${model} requested=${requestedEffort ?? "default"} effective=${effort}`);
          await startTurnWithRetry((m, p) => srv.request(m, p), {
            threadId: state.threadId,
            input: [{ type: "text", text: prompt, text_elements: [] }],
            summary: process.env.SHIM_REASONING_SUMMARY || "detailed",
            ...(effort ? { effort: String(effort) } : {}),
          }, { log });
        }
        // mark fed
        state.sent = blocks.map(blockHash);
        idMap.markFed(blocks, state.sent);
        idMap.markFed(assistantBlocks, assistantBlocks.map(blockHash));
        state.meta = Object.fromEntries(blocks.map(b => [blockHash(b), blockMeta(b)])); // per-block len/head/tail for history-edit forensics
        persistState(key, state);

        // wait for turn completion (or first parked tool call); heartbeat every 15s so a
        // long silent turn (encrypted reasoning at high effort) is visible in the journal
        const deadline = Date.now() + 180000;
        let lastBeat = Date.now();
        while (!done && Date.now() < deadline) {
          if (pendingToolCalls(state).length) {
            await new Promise(r => setTimeout(r, 300)); // batch only; correctness does not depend on this grace period
            break;
          }
          if (Date.now() - lastBeat > 15000) {
            lastBeat = Date.now();
            log(`[turn] ${elapsed()} still running (reasoning=${reasoningChars}ch text=${agentBuf.length}ch)`);
          }
          await new Promise(r => setTimeout(r, 120));
        }
        parkedCalls = pendingToolCalls(state);
        if (!done && !parkedCalls.length) log(`[turn] ${elapsed()} TIMEOUT waiting for turn completion`);

        // Wait until the response boundary to choose the fallback: a real summary
        // may arrive after usage. Emit once, before finish/tool_calls, including on
        // tool pauses and failed turns. A blank summary separator isn't real thinking.
        // Usage is reported after a model step, not continuously while it is thinking.
        usage = pendingCodexUsage(state);
        if (!hasReadableReasoning && usage.reasoning > 0) {
          notice("Reasoning недоступен", `${model}; ${usage.reasoning} токенов без summary`);
          log(`[turn] ${elapsed()} reasoning summary unavailable tokens=${usage.reasoning}`);

        }

        const finish = fr => sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: fr }] });
        if (parkedCalls.length) {
          const tc = parkedCalls.map((c, i) => ({ index: i, id: c.callId, type: "function",
            function: { name: c.name, arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {}) } }));
          if (tools && agentBuf) sse(res, { ...base, choices: [{ index: 0, delta: { content: agentBuf } }] });
          if (sse(res, { ...base, choices: [{ index: 0, delta: { tool_calls: tc } }] })) {
            // The late call belongs to THIS Vellum reply, not the earlier HTTP
            // response that happened to start the still-running upstream turn.
            for (const call of parkedCalls) {
              const parked = state.parked[call.callId];
              if (replyId && parked) {
                try { idMap.recordCli(`${replyId}/${call.callId}`, parked.cliId, "tool_use", { part: call.callId, session: state.threadId }); }
                catch (e) { log(`[ids] record tool call failed: ${e.message}`); }
              }
            }
            markToolsDelivered(state, parkedCalls);
            persistState(key, state);
          }
          finish("tool_calls");
          log(`[res] tool_calls=${parkedCalls.map(c => c.name).join(",")} ${Date.now() - t0}ms`);
        } else if (turnError) {
          notice("Ошибка CLI", `${model}; ${String(turnError).slice(0, 120)}`);
          sse(res, { error: { message: String(turnError), type: "server_error" } });
        } else {
          if (tools && agentBuf) sse(res, { ...base, choices: [{ index: 0, delta: { content: agentBuf } }] });
          finish("stop");
        }
        const usageChunk = codexUsageChunk(usage);
        if (usageChunk && sse(res, { ...base, choices: [], usage: usageChunk })) {
          acknowledgeCodexUsage(state, usage);
          persistState(key, state);
        }
        res.write("data: [DONE]\n\n");
        res.close();
        threadHandlers.delete(state.threadId);
        if (oneUse) {
          if (Object.keys(state.parked || {}).length) {
            persistState(key, state); // tool round trip pending: keep state in memory until it lands
          } else {
            destroyOneUseState(key, state, "turn done");
            log(`[oneuse] ${key.slice(0, 32)} turn done — thread deleted, nothing persisted`);
          }
        }
        log(`[res] ${agentBuf.length} chars parked=${parkedCalls.length} ${Date.now() - t0}ms`);
      } catch (e) {
        log("[err]", e);
        fail(e);
      }
    },
  });
  return new Response(stream, { headers });
}

function saveStateAndRethrow(key, st) { persistState(key, st); }

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 255,
  async fetch(req) { return noticeTransport.fetch(req, handleRequest); },
});
async function handleRequest(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models" && req.method === "GET") {
      return jsonResp({ object: "list", data: models().map(m => ({ id: m, object: "model", created: 0, owned_by: "codex-cli" })) });
    }
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      try { return await handleChat(req); }
      catch (e) { log("[err]", e); return jsonResp({ error: { message: String(e), type: "server_error" } }, 500); }
    }
    if (url.pathname === "/chats") {
      const { readdirSync, statSync } = await import("fs");
      const chats = readdirSync(SESS_DIR).filter(f => f.endsWith(".json")).map(f => {
        const st = JSON.parse(readFileSync(join(SESS_DIR, f), "utf8"));
        return { file: f, model: st.model, threadId: st.threadId, parked: Object.keys(st.parked || {}).length,
          ageMin: Math.round((Date.now() - statSync(join(SESS_DIR, f)).mtimeMs) / 60000) };
      });
      return jsonResp({ chats, activeHttpHandlers: threadHandlers.size,
        compactingThreads: [...compactLocks.values()].map(lock => lock.status),
        runningThreads: [...threadOwners.values()].filter(owner => owner.running && !owner.retired).length,
        queuedToolCount: [...threadOwners.values()].filter(owner => !owner.retired)
          .reduce((n, owner) => n + pendingToolCalls(owner.state).length, 0) });
    }
    return jsonResp({ error: "not found" }, 404);
}

log(`codex-shim v2 listening on 127.0.0.1:${PORT} (app-server, sandbox=${SANDBOX})`);
