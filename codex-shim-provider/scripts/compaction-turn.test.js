import { test, expect } from "bun:test";
import { createCompactionTracker, isCompactTurnBusy, startTurnWithRetry } from "./compaction-turn.js";

test("contextCompaction item alone does not finish the compaction turn", () => {
  const t = createCompactionTracker();
  t.onNotification("turn/started", { turn: { id: "compact" } });
  t.onNotification("item/completed", { turnId: "compact", item: { type: "contextCompaction" } });
  expect(t.finished).toBe(false);
  t.onNotification("turn/completed", { turn: { id: "compact", status: "completed" } });
  expect(t.finished).toBe(true); expect(t.compacted).toBe(true);
});

test("failed compaction turn finishes but is not compacted", () => {
  const t = createCompactionTracker();
  t.onNotification("turn/started", { turn: { id: "compact" } });
  t.onNotification("turn/completed", { turn: { id: "compact", status: "failed", error: { message: "boom" } } });
  expect(t.finished).toBe(true); expect(t.compacted).toBe(false); expect(t.state.failed).toBe("boom");
});

test("busy detection matches only the Compact turn kind", () => {
  expect(isCompactTurnBusy(new Error("failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }"))).toBe(true);
  expect(isCompactTurnBusy(new Error("ActiveTurnNotSteerable { turn_kind: Review }"))).toBe(false);
  expect(isCompactTurnBusy(new Error("app-server died"))).toBe(false);
});

test("turn/start retries while compaction turn closes, then succeeds", async () => {
  let calls = 0; const sleeps = [];
  const request = async () => { if (++calls < 3) throw new Error("ActiveTurnNotSteerable { turn_kind: Compact }"); return { ok: 1 }; };
  const r = await startTurnWithRetry(request, {}, { sleep: async ms => sleeps.push(ms) });
  expect(r).toEqual({ ok: 1 }); expect(calls).toBe(3); expect(sleeps).toEqual([500, 500]);
});

test("turn/start does not retry unrelated errors and gives up after timeout", async () => {
  await expect(startTurnWithRetry(async () => { throw new Error("other"); }, {})).rejects.toThrow("other");
  let clock = 0, calls = 0;
  const p = startTurnWithRetry(async () => { calls++; throw new Error("ActiveTurnNotSteerable { turn_kind: Compact }"); }, {},
    { timeoutMs: 2000, delayMs: 500, now: () => clock, sleep: async ms => { clock += ms; } });
  await expect(p).rejects.toThrow("ActiveTurnNotSteerable");
  expect(calls).toBe(5); // attempts at t=0,500,1000,1500,2000
});

import { createCompactionLock, CompactionBusyError } from "./compaction-turn.js";

function fixture(request = async () => ({})) {
  let now = 0, serial = 0;
  const timers = new Map(), calls = [], logs = [], finishes = [];
  const lock = createCompactionLock({ threadId: "t", request: async (m, p) => { calls.push([m, p]); return request(m, p); },
    softTimeoutMs: 180, interruptAfterMs: 600, now: () => now,
    setTimer: (fn, ms) => { timers.set(++serial, { at: now + ms, fn }); return serial; },
    clearTimer: id => timers.delete(id), log: m => logs.push(m), onFinish: r => finishes.push(r) });
  const tick = async ms => { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } await Promise.resolve(); await Promise.resolve(); };
  const start = () => lock.onNotification("turn/started", { turn: { id: "compact-1" } });
  const end = (status = "completed", id = "compact-1") => lock.onNotification("turn/completed", { turn: { id, status } });
  return { lock, calls, logs, finishes, timers, tick, start, end };
}

test("wait timeout and slow threshold retain guard; no turn/start; late completion releases", async () => {
  const f = fixture(); f.lock.start(); f.start();
  const waiting = f.lock.wait(200).catch(e => e);
  await f.tick(201); expect(await waiting).toBeInstanceOf(CompactionBusyError);
  expect(f.lock.finished).toBe(false); expect(f.finishes).toHaveLength(0);
  expect(f.calls.map(x => x[0])).toEqual(["thread/compact/start"]);
  expect(f.logs).toContain("slow compaction; lock retained");
  f.end(); expect((await f.lock.wait()).compacted).toBe(true);
  expect(f.finishes).toHaveLength(1); expect(f.timers.size).toBe(0);
});

test("watchdog interrupt acknowledgement never unlocks; confirmed interruption does", async () => {
  const f = fixture(); f.lock.start(); f.start(); await f.tick(601);
  expect(f.calls[1]).toEqual(["turn/interrupt", { threadId: "t", turnId: "compact-1" }]);
  expect(f.lock.finished).toBe(false);
  f.end("interrupted"); expect(await f.lock.done).toMatchObject({ compacted: false, failed: "compaction turn interrupted" });
  expect(f.timers.size).toBe(0);
});

test("missing turn id is fail-closed; late started notification triggers one interrupt", async () => {
  const f = fixture(); f.lock.start(); await f.tick(601);
  expect(f.calls).toHaveLength(1); expect(f.lock.finished).toBe(false);
  f.start(); await f.tick(1); f.start(); await f.tick(1);
  expect(f.calls).toHaveLength(2); f.end();
});

test("interrupt failure retains lock until confirmed terminal event", async () => {
  const f = fixture(async m => { if (m === "turn/interrupt") throw new Error("cannot interrupt"); });
  f.lock.start(); f.start(); await f.tick(601); await f.tick(1);
  expect(f.lock.finished).toBe(false); f.end(); expect((await f.lock.done).compacted).toBe(true);
});

test("wrong turn completion and contextCompaction item do not unlock", async () => {
  const f = fixture(); f.lock.start(); f.start(); f.end("completed", "other");
  f.lock.onNotification("item/completed", { item: { type: "contextCompaction" } });
  expect(f.lock.finished).toBe(false); f.end(); expect((await f.lock.done).compacted).toBe(true);
});

test("upstream process exit releases all waiters as failure and clears timers", async () => {
  const f = fixture(); f.lock.start(); f.start();
  const a = f.lock.wait(), b = f.lock.wait(); f.lock.fail("app-server exited");
  expect(await a).toMatchObject({ compacted: false, failed: "app-server exited" });
  expect(await b).toEqual(await a); expect(f.timers.size).toBe(0);
  f.end(); expect(f.finishes).toHaveLength(1);
});

test("RPC error rejects compaction cleanly; Compact busy rejection retains guard", async () => {
  const f = fixture(async () => { throw new Error("bad request"); }); f.lock.start();
  expect(await f.lock.done).toMatchObject({ compacted: false, failed: "Error: bad request" });
  expect(f.timers.size).toBe(0);
  const busy = fixture(async () => { throw new Error("ActiveTurnNotSteerable { turn_kind: Compact }"); });
  busy.lock.start(); await busy.tick(1); await busy.tick(1);
  expect(busy.lock.finished).toBe(false); busy.lock.fail("app-server exited");
});

test("hung start RPC still permits watchdog and terminal notification processing", async () => {
  const f = fixture(m => m === "thread/compact/start" ? new Promise(() => {}) : Promise.resolve({}));
  f.lock.start(); f.start(); await f.tick(601);
  expect(f.calls).toHaveLength(2); f.end(); expect((await f.lock.done).compacted).toBe(true);
});

test("one chat's timeout cannot unlock another chat", async () => {
  const a = fixture(), b = fixture(); a.lock.start(); b.lock.start(); a.start(); b.start();
  a.end(); expect((await a.lock.done).compacted).toBe(true); expect(b.lock.finished).toBe(false);
  b.end("failed"); expect((await b.lock.done).compacted).toBe(false);
});

test("start RPC rejection after turn/started is uncertain: retain lock until terminal", async () => {
  const f = fixture(async () => { throw new Error("late start error"); });
  f.lock.start(); f.start(); await f.tick(1); await f.tick(1);
  expect(f.lock.finished).toBe(false); f.end(); expect((await f.lock.done).compacted).toBe(true);
});

import { nativeCompactionSkipReason } from "./compaction-turn.js";

test("earlier user turn cannot unlock an unbound compaction (Dec 1 regression)", async () => {
  const f = fixture(); f.lock.start();
  for (const status of ["completed", "interrupted", "failed"]) f.end(status, "previous-user-turn");
  expect(f.lock.finished).toBe(false); expect(f.lock.status.turnId).toBeNull();
  const waiting = f.lock.wait(200).catch(e => e); await f.tick(201);
  expect(await waiting).toBeInstanceOf(CompactionBusyError);
  f.start(); f.end("interrupted", "previous-user-turn");
  expect(f.lock.finished).toBe(false); f.end();
  expect((await f.lock.done).compacted).toBe(true);
});

test("missing terminal id never unlocks even after binding", () => {
  const t = createCompactionTracker();
  t.onNotification("turn/started", { turn: { id: "compact" } });
  t.onNotification("turn/completed", { turn: { status: "completed" } });
  expect(t.finished).toBe(false);
  t.onNotification("turn/completed", { turn: { id: "compact", status: "completed" } });
  expect(t.compacted).toBe(true);
});

test("known previous turn cannot bind via late start or context item", () => {
  const t = createCompactionTracker({ excludedTurnIds: ["previous"] });
  t.onNotification("turn/started", { turn: { id: "previous" } });
  t.onNotification("item/completed", { turnId: "previous", item: { type: "contextCompaction" } });
  t.onNotification("turn/completed", { turn: { id: "previous", status: "interrupted" } });
  expect(t.state.turnId).toBeNull(); expect(t.finished).toBe(false);
  t.onNotification("turn/started", { turn: { id: "compact" } });
  t.onNotification("turn/completed", { turn: { id: "compact", status: "completed" } });
  expect(t.compacted).toBe(true);
});

test("identified contextCompaction item may bind but cannot finish", () => {
  const t = createCompactionTracker();
  t.onNotification("item/completed", { item: { type: "contextCompaction" } });
  expect(t.state.turnId).toBeNull();
  t.onNotification("item/completed", { turnId: "compact", item: { type: "contextCompaction" } });
  expect(t.state.turnId).toBe("compact"); expect(t.finished).toBe(false);
  t.onNotification("turn/completed", { turn: { id: "other", status: "failed" } });
  expect(t.finished).toBe(false);
  t.onNotification("turn/completed", { turn: { id: "compact", status: "completed" } });
  expect(t.compacted).toBe(true);
});

test("post-fork native compaction decision uses current lifecycle, not old snapshot", () => {
  const base = { threadId: "t", state: { threadId: "t", parked: {} }, owner: { running: false } };
  expect(nativeCompactionSkipReason(base)).toBeNull();
  expect(nativeCompactionSkipReason({ ...base, state: { threadId: "replacement" } })).toBe("session replaced");
  expect(nativeCompactionSkipReason({ ...base, state: null })).toBe("session replaced");
  expect(nativeCompactionSkipReason({ ...base, hasLock: true })).toBe("another compaction is running");
  expect(nativeCompactionSkipReason({ ...base, hasHandler: true })).toBe("user turn in flight");
  expect(nativeCompactionSkipReason({ ...base, owner: { running: true } })).toBe("user turn in flight");
  expect(nativeCompactionSkipReason({ ...base, state: { threadId: "t", parked: { x: {} } } })).toBe("tool call in flight");
  expect(nativeCompactionSkipReason({ ...base, owner: { state: { parked: { x: {} } } } })).toBe("tool call in flight");
});
