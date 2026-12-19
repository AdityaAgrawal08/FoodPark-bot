import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const temp = mkdtempSync(join("/tmp/opencode", "fp-queue-"));
process.env.FOODPARK_STATE_DIR = join(temp, "state");
process.env.FOODPARK_ORDERS_DIR = join(temp, "orders");

const {
  QUEUES_DIR,
  RESET_MARKER,
  activeQueueItems,
  appendQueueRequest,
  buildQueueChecks,
  createQueue,
  enqueueQueueRequest,
  groupQueueCandidates,
  parseQueueRequest,
  pendingQueueItems,
  performOneTimeReset,
  productIdentity,
  queuePathFor,
  readQueueFile,
  resolveQueueItem,
} = await import("../session-queue.js");

function expectError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.match(err.message, pattern);
    return true;
  });
}

const ctx = {
  odt: "19-Dec-2026",
  session: 2,
  sessionNo: "2",
  hour: 12,
  minute: 0,
  second: 0,
};

try {
  // Pipe expressions are ordered items, not choose-one alternatives.
  assert.deepEqual(parseQueueRequest("CHICKEN BIRYANI | Roti | Noodles", "1,2,3"), [
    { query: "CHICKEN BIRYANI", qty: 1 },
    { query: "Roti", qty: 2 },
    { query: "Noodles", qty: 3 },
  ]);
  assert.deepEqual(parseQueueRequest("A | B", "2"), [
    { query: "A", qty: 2 },
    { query: "B", qty: 2 },
  ]);
  assert.deepEqual(parseQueueRequest("A | B"), [
    { query: "A", qty: 1 },
    { query: "B", qty: 1 },
  ]);
  expectError(() => parseQueueRequest("A || B", "1,1,1"), /needs a name/);
  expectError(() => parseQueueRequest("A | B", "1,2,3"), /Got 3 quantities for 2 items/);
  expectError(() => parseQueueRequest("A", "0"), /Invalid quantity/);

  // Queue identity includes account, IST date, and session.
  const pathA = queuePathFor(ctx, "acc-1");
  const pathOtherLogin = queuePathFor(ctx, "acc-2");
  const pathOtherSession = queuePathFor({ ...ctx, session: 3 }, "acc-1");
  const pathOtherDate = queuePathFor({ ...ctx, odt: "20-Dec-2026" }, "acc-1");
  assert.notEqual(pathA, pathOtherLogin);
  assert.notEqual(pathA, pathOtherSession);
  assert.notEqual(pathA, pathOtherDate);
  assert.match(pathA, /acc-1-19-Dec-2026-s2\.json$/);

  // Requests and items keep insertion/pipe order, and a new session starts
  // with a separate empty queue.
  const queue = createQueue(ctx, "acc-1");
  assert.equal(queue.loginId, "acc-1");
  assert.equal(queue.jobId, queue.queueId);
  assert.equal(queue.status, "running");
  appendQueueRequest(queue, parseQueueRequest("A | B", "1,2"), {
    raw: "A | B",
    first: true,
    autoConfirm: true,
  });
  appendQueueRequest(queue, parseQueueRequest("C", "1"), { raw: "C" });
  assert.deepEqual(
    queue.items.map((item) => [item.lineId, item.query, item.qty, item.requestSeq]),
    [
      [1, "A", 1, 1],
      [2, "B", 2, 1],
      [3, "C", 1, 2],
    ]
  );
  assert.equal(queue.items[0].first, true);
  assert.equal(queue.items[0].autoConfirm, true);
  assert.equal(queue.items[2].first, false);

  const otherSession = createQueue({ ...ctx, session: 3 }, "acc-1");
  assert.notEqual(otherSession.queueId, queue.queueId);
  assert.equal(otherSession.items.length, 0);

  // A custom maximum age is applied to a newly created queue even though it
  // starts in the running state, and the configured interval is preserved.
  const shortQueue = createQueue(ctx, "acc-short", {
    maxMinutes: 5,
    intervalSec: 3,
  });
  const beforeDeadline = Date.now();
  appendQueueRequest(shortQueue, [{ query: "Idli", qty: 1 }], {
    ctx,
    maxMinutes: 5,
    intervalSec: 3,
  });
  const shortTtlMs = Date.parse(shortQueue.deadline) - beforeDeadline;
  assert.ok(shortTtlMs <= 5 * 60_000 + 500, `unexpected deadline ${shortQueue.deadline}`);
  assert.ok(shortTtlMs > 4 * 60_000, `deadline was not set from maxMinutes`);
  assert.equal(shortQueue.intervalSec, 3);

  // Persisted queue updates are atomic and validated.
  const { path, queue: saved } = await enqueueQueueRequest(ctx, "acc-1", [
    { query: "Masala Dosa", qty: 2 },
  ], { raw: "Masala Dosa", source: "cli" });
  assert.equal(path, pathA);
  const loaded = readQueueFile(path);
  assert.equal(loaded.items.length, 1);
  assert.equal(loaded.items[0].query, "Masala Dosa");
  assert.equal(loaded.items[0].qty, 2);
  const collisionPath = queuePathFor(ctx, "acc 1");
  const collision = await enqueueQueueRequest(ctx, "acc 1", [{ query: "Idli", qty: 1 }]);
  assert.equal(collision.path, collisionPath);
  await assert.rejects(
    () =>
      enqueueQueueRequest(ctx, "acc?1", [{ query: "Roti", qty: 1 }]),
    /different login/
  );
  assert.equal(
    readQueueFile(collisionPath).items.length,
    1,
    "mismatched login must not append to a colliding queue path"
  );
  rmSync(collisionPath, { force: true });

  // Queue items are resolved in order and duplicates are grouped in first
  // occurrence order for one payment.
  const menu = [
    { pid: "P1", sku: "S1", tb: "T1", name: "Dosa", price: 40, stock: 5 },
    { pid: "P2", sku: "S2", tb: "T2", name: "Idli", price: 20, stock: 5 },
  ];
  const orderQueue = createQueue(ctx, "acc-1");
  appendQueueRequest(orderQueue, [
    { query: "Idli", qty: 1 },
    { query: "Dosa", qty: 2 },
    { query: "Idli", qty: 1 },
  ]);
  const resolved = pendingQueueItems(orderQueue).map((item) =>
    resolveQueueItem(menu, item)
  );
  assert.deepEqual(
    resolved.map((row) => row.result),
    ["available", "available", "available"]
  );
  const checks = buildQueueChecks(resolved, "2026-12-19T00:00:00.000Z");
  const candidates = groupQueueCandidates(resolved, checks);
  assert.deepEqual(
    candidates.map((candidate) => [
      candidate.item.name,
      candidate.qty,
      candidate.lineIds,
      productIdentity(candidate.item),
    ]),
    [
      ["Idli", 2, [1, 3], "S2_P2_T2"],
      ["Dosa", 2, [2], "S1_P1_T1"],
    ]
  );

  // Ambiguity is reported unless --first was requested.
  const ambiguousMenu = [
    { pid: "P1", sku: "S1", tb: "T1", name: "Dosa Special", price: 40, stock: 5 },
    { pid: "P2", sku: "S2", tb: "T2", name: "Dosa Deluxe", price: 50, stock: 5 },
  ];
  const ambiguous = resolveQueueItem(ambiguousMenu, {
    lineId: 1,
    query: "Dosa",
    qty: 1,
  });
  assert.equal(ambiguous.result, "ambiguous");
  assert.equal(ambiguous.matchCount, 2);
  const first = resolveQueueItem(
    ambiguousMenu,
    { lineId: 1, query: "Dosa", qty: 1 },
    { first: true }
  );
  assert.equal(first.result, "available");
  assert.equal(first.item.name, "Dosa Deluxe");

  // One-time reset removes previous local orders, queues, and job state but
  // preserves the Telegram cursor so old commands cannot replay.
  const stateDir = process.env.FOODPARK_STATE_DIR;
  const ordersDir = process.env.FOODPARK_ORDERS_DIR;
  mkdirSync(join(ordersDir, "nested"), { recursive: true });
  mkdirSync(QUEUES_DIR, { recursive: true });
  writeFileSync(join(ordersDir, "state.json"), '{"lastOrder":{"orderNumber":"OLD"}}\n');
  writeFileSync(join(ordersDir, "order-OLD-qr.png"), "png");
  writeFileSync(join(ordersDir, "nested", "x"), "x");
  writeFileSync(join(QUEUES_DIR, "old.json"), '{"old":true}\n');
  writeFileSync(join(stateDir, "job.json"), '{"jobId":"old"}\n');
  writeFileSync(join(stateDir, "job.json.tmp-1"), "tmp");
  writeFileSync(join(stateDir, "telegram.json"), '{"lastUpdateId":42}\n');

  const firstReset = performOneTimeReset();
  assert.equal(firstReset.performed, true);
  assert.equal(existsSync(join(ordersDir, "state.json")), false);
  assert.equal(existsSync(join(ordersDir, "order-OLD-qr.png")), false);
  assert.equal(existsSync(join(ordersDir, "nested")), false);
  assert.equal(existsSync(QUEUES_DIR), false);
  assert.equal(existsSync(join(stateDir, "job.json")), false);
  assert.equal(existsSync(join(stateDir, "job.json.tmp-1")), false);
  assert.equal(existsSync(RESET_MARKER), true);
  assert.deepEqual(
    JSON.parse(readFileSync(join(stateDir, "telegram.json"), "utf8")),
    { lastUpdateId: 42 }
  );

  const secondReset = performOneTimeReset();
  assert.equal(secondReset.performed, false);
  assert.equal(secondReset.reason, "already-done");
  assert.equal(activeQueueItems({ items: [] }).length, 0);

  console.log("queue tests passed");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
