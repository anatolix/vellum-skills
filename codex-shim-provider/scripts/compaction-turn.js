// Native compaction runs as its own Codex turn (turn_kind: Compact). The thread is only free
// for a new turn/start after that turn's turn/completed; item/completed(contextCompaction)
// arrives earlier and must NOT release waiting turns (that race produced
// "ActiveTurnNotSteerable { turn_kind: Compact }" on Oct 4 2026).

export function createCompactionTracker({ excludedTurnIds = [], log = () => {} } = {}) {
  const excluded = new Set(excludedTurnIds.filter(Boolean));
  const s = { sawCompactionItem: false, turnCompleted: false, failed: null, turnId: null };
  return {
    state: s,
    onNotification(method, p = {}) {
      const id = p.turn?.id || p.turnId;
      if (id && excluded.has(id)) {
        if (method === "turn/started" || method === "turn/completed") log(`ignored previous turn: ${method} id=${id}`);
        return;
      }
      // A completion is never identity evidence. In particular compact/start
      // can interrupt an earlier user turn BEFORE starting its own Compact turn.
      const identityEvent = method === "turn/started" ||
        ((method === "item/started" || method === "item/completed") && p.item?.type === "contextCompaction");
      if (!s.turnId && identityEvent && id) {
        s.turnId = id;
        log(`bound compact turn id=${id} via ${method}`);
      }
      if (!s.turnId || !id || id !== s.turnId) {
        if (method === "turn/completed") log(`ignored unbound/foreign completion id=${id || "missing"} expected=${s.turnId || "unbound"}`);
        return;
      }
      if (method === "item/completed" && p.item?.type === "contextCompaction") s.sawCompactionItem = true;
      if (method === "turn/completed") {
        log(`compact terminal id=${id} status=${p.turn?.status || "unknown"}`);
        if (p.turn?.status !== "completed" || p.turn?.error) s.failed = p.turn?.error?.message || `compaction turn ${p.turn?.status || "unknown"}`;
        else s.turnCompleted = true;
      }
    },
    get finished() { return s.turnCompleted || s.failed != null; },
    get compacted() { return s.turnCompleted && s.failed == null; },
  };
}

// Called AGAIN after the slow summary fork, immediately before installing the
// native guard (no await between this decision and lock registration).
export function nativeCompactionSkipReason({ threadId, state, owner, hasHandler, hasLock }) {
  if (!state || state.threadId !== threadId || owner?.retired) return "session replaced";
  if (hasLock) return "another compaction is running";
  if (Object.keys(state.parked || {}).length || Object.keys(owner?.state?.parked || {}).length) return "tool call in flight";
  if (owner?.running || hasHandler) return "user turn in flight";
  return null;
}

export function isCompactTurnBusy(e) {
  return /ActiveTurnNotSteerable\s*\{\s*turn_kind:\s*Compact\s*\}/.test(String(e?.message ?? e));
}

// turn/start that tolerates a compaction turn still closing out. Only the Compact busy error is
// retried; any other error is thrown immediately.
export async function startTurnWithRetry(request, params, opts = {}) {
  const { timeoutMs = 10000, delayMs = 500, log = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now() } = opts;
  const t0 = now(); let attempt = 0;
  while (true) {
    try { return await request("turn/start", params); }
    catch (e) {
      if (!isCompactTurnBusy(e) || now() - t0 + delayMs > timeoutMs) throw e;
      attempt++; log(`[compact] turn/start busy (compaction turn still active) — retry ${attempt} in ${delayMs}ms`);
      await sleep(delayMs);
    }
  }
}

// A caller's wait budget is NOT the upstream turn's lifetime. Keep this guard
// registered after slow/wait timeouts, until a terminal notification (or process exit).
export class CompactionBusyError extends Error {
  constructor() {
    super("Сжатие истории ещё идёт. Запрос не отправлен в Codex; повторите после завершения сжатия.");
    this.code = "compaction_in_progress";
  }
}

export function createCompactionLock({ threadId, request, softTimeoutMs = 180000,
  interruptAfterMs = 600000, log = () => {}, onFinish = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), excludedTurnIds = [] }) {
  const tracker = createCompactionTracker({ excludedTurnIds, log });
  const startedAt = now();
  let resolveDone, settled = false, started = false, interruptDue = false, interruptSent = false;
  let softTimer, hardTimer;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const finish = failed => {
    if (settled) return;
    settled = true;
    clearTimer(softTimer); clearTimer(hardTimer);
    const result = { compacted: !failed && tracker.compacted, failed: failed || tracker.state.failed,
      elapsedMs: now() - startedAt };
    try { onFinish(result); } catch (e) { log(`completion callback failed: ${e}`); }
    resolveDone(result);
  };
  const interrupt = () => {
    if (settled || !interruptDue || interruptSent || !tracker.state.turnId) return;
    interruptSent = true;
    log(`watchdog: interrupting compact turn ${tracker.state.turnId}; keeping lock until turn/completed`);
    // An accepted interrupt is not completion. Even an RPC that never responds
    // must not prevent processing the eventual terminal notification.
    Promise.resolve().then(() => { if (!settled) return request("turn/interrupt", { threadId, turnId: tracker.state.turnId }); })
      .catch(e => log(`interrupt failed (lock retained): ${e}`));
  };
  return {
    done,
    get finished() { return settled; },
    get status() { return { threadId, turnId: tracker.state.turnId, ageMs: now() - startedAt, interruptSent }; },
    start() {
      if (started || settled) return;
      started = true;
      softTimer = setTimer(() => log("slow compaction; lock retained"), softTimeoutMs);
      hardTimer = setTimer(() => {
        interruptDue = true;
        if (!tracker.state.turnId) log("watchdog: no compact turn id; lock retained, manual recovery required");
        interrupt();
      }, interruptAfterMs);
      Promise.resolve().then(() => { if (!settled) return request("thread/compact/start", { threadId }); }).catch(e => {
        if (settled) return;
        // Another Compact turn may already exist: rejection does not prove idle.
        if (isCompactTurnBusy(e) || tracker.state.turnId) { log(`start uncertain/busy (lock retained): ${e}`); return; }
        finish(String(e));
      });
    },
    onNotification(method, p) {
      if (settled) return;
      tracker.onNotification(method, p);
      if (tracker.finished) finish();
      else interrupt();
    },
    fail(reason) { finish(reason); }, // only when app-server is known dead
    async wait(timeoutMs = 200000) {
      if (settled) return done;
      let timer;
      try {
        return await Promise.race([done, new Promise((_, reject) => {
          timer = setTimer(() => reject(new CompactionBusyError()), timeoutMs);
        })]);
      } finally { clearTimer(timer); }
    },
  };
}
