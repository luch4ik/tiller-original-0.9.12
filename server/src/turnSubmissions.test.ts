import test from "node:test";
import assert from "node:assert/strict";
import { TurnSubmissions } from "./turnSubmissions.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("completed and uncertain submissions survive helm restart", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tiller-retry-"));
  try {
    const file = path.join(dir, "ledger.json");
    const params = { threadId: "t", clientUserMessageId: "c" };
    await new TurnSubmissions(file).run("turn/start", params, async () => ({ ok: true }));
    assert.deepEqual(await new TurnSubmissions(file).run("turn/start", params, async () => { throw Error("duplicate"); }), { ok: true });
    const pending = { ...params, clientUserMessageId: "pending" };
    void new TurnSubmissions(file).run("turn/start", pending, () => new Promise(() => {}));
    await assert.rejects(new TurnSubmissions(file).run("turn/start", pending, async () => ({})), /outcome unknown/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("concurrent and lost-ack retries run once; new IDs and threads remain independent", async () => {
  const ledger = new TurnSubmissions();
  let starts = 0;
  const submit = async () => { starts++; return { accepted: true }; };
  const params = { threadId: "test", clientUserMessageId: "one", input: "synthetic" };
  const result = await Promise.all([ledger.run("turn/start", params, submit), ledger.run("turn/start", params, submit)]);
  assert.deepEqual(result, [{ accepted: true }, { accepted: true }]);
  await ledger.run("turn/start", params, submit);
  assert.equal(starts, 1);
  await assert.rejects(ledger.run("turn/start", { ...params, input: "different" }, submit), /different content/);
  await ledger.run("turn/start", { ...params, clientUserMessageId: "two" }, submit);
  await ledger.run("turn/start", { ...params, threadId: "other" }, submit);
  assert.equal(starts, 3);
});
test("an uncertain upstream failure cannot silently resubmit", async () => {
  const ledger = new TurnSubmissions();
  let starts = 0;
  const params = { threadId: "test", clientUserMessageId: "unknown" };
  const submit = async () => { starts++; throw new Error("timeout"); };
  await assert.rejects(ledger.run("turn/start", params, submit), /timeout/);
  await assert.rejects(ledger.run("turn/start", params, submit), /timeout/);
  assert.equal(starts, 1);
});

test("a corrupt ledger is set aside instead of crashing the helm, and rows are capped and aged out", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tiller-retry-"));
  try {
    const file = path.join(dir, "ledger.json");
    const { writeFileSync, readdirSync } = await import("node:fs");
    writeFileSync(file, "");
    let clock = 1_000_000;
    const ledger = new TurnSubmissions(file, () => clock);
    assert.equal(ledger.size, 0);
    assert.ok(readdirSync(dir).some((f) => f.startsWith("ledger.json.corrupt-")));
    // Oversized client ids are refused before anything is persisted.
    await assert.rejects(ledger.run("turn/start", { threadId: "t", clientUserMessageId: "x".repeat(129) }, async () => ({})), /128/);
    assert.equal(ledger.size, 0);
    // Age-out: a week-old settled row is pruned on the next save.
    await ledger.run("turn/start", { threadId: "t", clientUserMessageId: "old" }, async () => ({ ok: 1 }));
    clock += 8 * 24 * 60 * 60_000;
    await ledger.run("turn/start", { threadId: "t", clientUserMessageId: "new" }, async () => ({ ok: 2 }));
    assert.equal(ledger.size, 1);
    // Count cap: never more than LEDGER_MAX_ENTRIES settled rows on disk.
    const { LEDGER_MAX_ENTRIES } = await import("./turnSubmissions.js");
    for (let i = 0; i < LEDGER_MAX_ENTRIES + 50; i++) await ledger.run("turn/start", { threadId: "t", clientUserMessageId: "n" + i }, async () => i);
    assert.ok(ledger.size <= LEDGER_MAX_ENTRIES, String(ledger.size));
    assert.ok(new TurnSubmissions(file).size <= LEDGER_MAX_ENTRIES);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a refusal before the submit is forgotten, so the client's resend (even on another model) is a fresh attempt", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tiller-retry-"));
  try {
    const { RejectedBeforeSubmit } = await import("./turnSubmissions.js");
    const file = path.join(dir, "ledger.json");
    const ledger = new TurnSubmissions(file);
    const params = { threadId: "t", clientUserMessageId: "resent", input: "hi" };
    let starts = 0;
    await assert.rejects(ledger.run("turn/start", params, async () => { starts++; throw new RejectedBeforeSubmit("Claude handoff is in progress; retry when Take control finishes."); }), /handoff/);
    assert.equal(ledger.size, 0);
    // Same id, same content: runs again instead of replaying "retry shortly" for a week.
    assert.deepEqual(await ledger.run("turn/start", params, async () => { starts++; return { ok: 1 }; }), { ok: 1 });
    // Same id, another model: a fresh attempt too, never "already used for different content".
    const again = { ...params, clientUserMessageId: "resent-2" };
    await assert.rejects(ledger.run("turn/start", again, async () => { throw new RejectedBeforeSubmit("busy"); }));
    assert.deepEqual(await ledger.run("turn/start", { ...again, model: "tiller-proxy::other" }, async () => { starts++; return { ok: 2 }; }), { ok: 2 });
    assert.equal(starts, 3);
    // An unknown outcome is still remembered (and survives a restart).
    const unknown = { ...params, clientUserMessageId: "unknown" };
    await assert.rejects(ledger.run("turn/start", unknown, async () => { throw new Error("socket hang up"); }), /hang up/);
    await assert.rejects(new TurnSubmissions(file).run("turn/start", unknown, async () => ({ ran: true })), /hang up/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the outcome-unknown marker is on disk before the submit is queued; without it nothing is sent", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tiller-retry-"));
  try {
    const { readFileSync, writeFileSync } = await import("node:fs");
    const file = path.join(dir, "ledger.json");
    let onDisk: any;
    await new TurnSubmissions(file).run("turn/start", { threadId: "t", clientUserMessageId: "m" }, async () => {
      onDisk = JSON.parse(readFileSync(file, "utf8"));
      return {};
    });
    assert.match(Object.values(onDisk as Record<string, any>)[0].error, /outcome unknown/);
    // A ledger that cannot be written refuses the message rather than sending it unrecorded.
    writeFileSync(path.join(dir, "not-a-dir"), "");
    const broken = new TurnSubmissions(path.join(dir, "not-a-dir", "ledger.json"));
    let sent = false;
    const refused = await broken.run("turn/start", { threadId: "t", clientUserMessageId: "n" }, async () => { sent = true; return {}; }).catch(e => e);
    assert.equal(sent, false);
    assert.equal(refused.status, 503);
    assert.equal(refused.retryable, true);
    assert.equal(broken.size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a ledger save that fails after the submit changes nothing and never escapes as an unhandled rejection", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tiller-retry-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const quiet = console.error;
  console.error = () => {};
  try {
    const ledger = new TurnSubmissions(path.join(dir, "ledger.json"));
    const original = (ledger as any).save.bind(ledger);
    let saves = 0;
    (ledger as any).save = () => { if (++saves > 1) throw new Error("ENOSPC: no space left on device"); original(); };
    assert.deepEqual(await ledger.run("turn/start", { threadId: "t", clientUserMessageId: "ok" }, async () => ({ accepted: true })), { accepted: true });
    saves = 0;
    await assert.rejects(ledger.run("turn/start", { threadId: "t", clientUserMessageId: "bad" }, async () => { throw new Error("upstream said no"); }), /upstream said no/);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    console.error = quiet;
    process.off("unhandledRejection", onUnhandled);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transient failures expire on lookup and definite preconnect failures are immediately resendable', async () => {
  const { LEDGER_ERROR_MAX_AGE_MS } = await import('./turnSubmissions.js');
  let clock = 100_000;
  const ledger = new TurnSubmissions(undefined, () => clock);
  const params = { threadId: 'hermes-test', clientUserMessageId: 'same' };
  await assert.rejects(ledger.run('turn/start', params, async () => { throw new Error('socket hang up'); }), /hang up/);
  await assert.rejects(ledger.run('turn/start', params, async () => 'too soon'), /hang up/);
  clock += LEDGER_ERROR_MAX_AGE_MS + 1;
  assert.equal(await ledger.run('turn/start', params, async () => 'recovered'), 'recovered');
  const connect = { ...params, clientUserMessageId: 'connect' };
  await assert.rejects(ledger.run('turn/start', connect, async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
  }));
  assert.equal(await ledger.run('turn/start', connect, async () => 'connected'), 'connected');
});
