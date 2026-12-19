/**
 * Persistent per-session order queue shared by the manual CLI and the
 * Telegram daemon.
 *
 * One queue file exists for each IST date + session number. A queue contains
 * ordered requests; every request can contain several items. Items are always
 * processed in request order and then item order.
 */

import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  FatalError,
  SESSION_NAMES,
  STATE_DIR,
  ORDERS_DIR,
  isProcessAlive,
  rankMenuMatches,
  sleep,
} from "./foodpark.js";

export const QUEUE_VERSION = 2;
export const QUEUES_DIR = join(STATE_DIR, "queues");
export const RESET_MARKER = join(STATE_DIR, ".reset-v2.json");
const RESET_LOCK = join(STATE_DIR, ".reset.lock");
const DAEMON_LOCK = join(STATE_DIR, "daemon.lock");

export const QUEUE_STATUSES = new Set([
  "running",
  "completed",
  "cancelled",
  "expired",
  "failed",
  "blocked",
  "needs_attention",
]);
export const QUEUE_PHASES = new Set(["checking", "ordering", "paying"]);
export const ITEM_STATUSES = new Set([
  "pending",
  "in_flight",
  "ordered",
  "needs_choice",
  "cancelled",
]);

export function queueIdFor(ctx, loginId = "") {
  const account = String(loginId || "account")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_");
  return `${account || "account"}-${ctx.odt}-s${ctx.session}`.replace(
    /[^A-Za-z0-9._-]/g,
    "_"
  );
}

export function queuePathFor(ctx, loginId = "") {
  return join(QUEUES_DIR, `${queueIdFor(ctx, loginId)}.json`);
}

// A queue lives until the next IST midnight or an optional maximum age.
// Session changes are handled separately by checking the queue identity.
export function queueDeadline(ctx, maxMinutes = 1440) {
  const secondsIntoDay =
    Number(ctx.hour || 0) * 3600 +
    Number(ctx.minute || 0) * 60 +
    Number(ctx.second || 0);
  const untilMidnight = Math.max(60, 86_400 - secondsIntoDay);
  const limitMs =
    Number.isFinite(maxMinutes) && maxMinutes > 0
      ? maxMinutes * 60_000
      : untilMidnight * 1000;
  return new Date(Date.now() + Math.min(untilMidnight * 1000, limitMs)).toISOString();
}

export function createQueue(
  ctx,
  loginId = "",
  { maxMinutes = 1440, intervalSec = null } = {}
) {
  const now = new Date().toISOString();
  const queueId = queueIdFor(ctx, loginId);
  return {
    version: QUEUE_VERSION,
    queueId,
    jobId: queueId,
    loginId: loginId || "",
    date: ctx.odt,
    sessionNo: String(ctx.session),
    session: SESSION_NAMES[ctx.session],
    status: "running",
    phase: "checking",
    createdAt: now,
    updatedAt: now,
    deadline: queueDeadline(ctx, maxMinutes),
    intervalSec:
      Number.isInteger(intervalSec) && intervalSec > 0 ? intervalSec : 10,
    requests: [],
    items: [],
    payments: [],
    lastNotice: null,
    lastNoticeAt: null,
    notifiedNotices: [],
    lastRoundAt: null,
    cancelRequested: false,
    currentOrderNumber: null,
    needsAttentionOrderNumber: null,
  };
}

function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FatalError(`${label} is not an object.`);
  }
}

export function validateQueue(queue) {
  assertObject(queue, "queue");
  if (queue.version !== QUEUE_VERSION) {
    throw new FatalError(`Unsupported queue version "${queue.version}".`);
  }
  if (typeof queue.queueId !== "string" || !queue.queueId) {
    throw new FatalError("Queue has no queueId.");
  }
  if (typeof queue.date !== "string" || !queue.date) {
    throw new FatalError("Queue has no date.");
  }
  if (!QUEUE_STATUSES.has(queue.status)) {
    throw new FatalError(`Queue has an unknown status "${queue.status}".`);
  }
  if (!QUEUE_PHASES.has(queue.phase)) {
    throw new FatalError(`Queue has an unknown phase "${queue.phase}".`);
  }
  if (!Number.isFinite(Date.parse(queue.deadline))) {
    throw new FatalError("Queue has an invalid deadline.");
  }
  if (!Array.isArray(queue.requests)) queue.requests = [];
  if (!Array.isArray(queue.items)) {
    throw new FatalError("Queue has no items array.");
  }
  if (!Array.isArray(queue.payments)) queue.payments = [];
  if (!Array.isArray(queue.notifiedNotices)) queue.notifiedNotices = [];
  if (typeof queue.cancelRequested !== "boolean") queue.cancelRequested = false;

  const lineIds = new Set();
  for (const item of queue.items) {
    assertObject(item, "Queue item");
    if (!Number.isInteger(item.lineId) || lineIds.has(item.lineId)) {
      throw new FatalError("Queue has invalid line IDs.");
    }
    lineIds.add(item.lineId);
    if (typeof item.query !== "string" || !item.query.trim()) {
      throw new FatalError("Queue has an empty item query.");
    }
    if (typeof item.key !== "string" || !item.key) {
      throw new FatalError("Queue has an item without a key.");
    }
    if (!Number.isInteger(item.qty) || item.qty < 1) {
      throw new FatalError("Queue has an invalid quantity.");
    }
    if (!ITEM_STATUSES.has(item.status)) {
      throw new FatalError(`Queue item has an invalid status "${item.status}".`);
    }
    if (item.status === "needs_choice" && !Array.isArray(item.choices)) {
      item.choices = [];
    }
  }
  return queue;
}

export function readQueueFile(path) {
  try {
    const text = readFileSync(path, "utf8");
    if (!text.trim()) return null;
    return validateQueue(JSON.parse(text));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    if (err instanceof FatalError) throw err;
    throw new FatalError(`Could not read queue ${path}: ${err.message}`);
  }
}

export function writeQueueFile(path, queue) {
  validateQueue(queue);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(queue, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

function readLockFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function processOwnsLock(path, pid) {
  const owner = readLockFile(path);
  return owner?.pid === pid;
}

export async function withQueueLock(path, fn, { timeoutMs = 10_000 } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const started = Date.now();
  let fd;

  for (;;) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(
        fd,
        `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`
      );
      break;
    } catch (err) {
      if (err.code !== "EEXIST") {
        throw new FatalError(`Could not lock queue ${path}: ${err.message}`);
      }
      const owner = readLockFile(lockPath);
      let ageMs = Infinity;
      try {
        ageMs = Date.now() - statSync(lockPath).mtimeMs;
      } catch {
        /* vanished */
      }
      const alive = owner?.pid && isProcessAlive(owner.pid);
      if (!alive && ageMs > 10_000) {
        try {
          unlinkSync(lockPath);
        } catch {
          /* another process cleaned it */
        }
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new FatalError(
          `Queue ${path} is busy (lock ${lockPath}). Try again in a few seconds.`
        );
      }
      await sleep(25);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
    if (processOwnsLock(lockPath, process.pid)) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
    }
  }
}

export async function updateQueueFile(path, mutator) {
  return withQueueLock(path, async () => {
    const queue = readQueueFile(path);
    const result = await mutator(queue);
    if (result?.queue) writeQueueFile(path, result.queue);
    return result;
  });
}

export async function loadOrCreateQueue(ctx, loginId = "") {
  const path = queuePathFor(ctx, loginId);
  const existing = readQueueFile(path);
  if (!existing) {
    const queue = createQueue(ctx, loginId);
    writeQueueFile(path, queue);
    return { path, queue };
  }
  if (existing.loginId && loginId && existing.loginId !== loginId) {
    throw new FatalError(
      `The ${SESSION_NAMES[ctx.session]} queue belongs to a different login. ` +
        `Remove ${path} or use the matching LOGIN_ID.`
    );
  }
  if (!existing.loginId && loginId) {
    existing.loginId = loginId;
    writeQueueFile(path, existing);
  }
  return { path, queue: existing };
}

function nextRequestSeq(queue) {
  return (
    queue.requests.reduce((max, request) => Math.max(max, request.seq || 0), 0) + 1
  );
}

function nextLineId(queue) {
  return queue.items.reduce((max, item) => Math.max(max, item.lineId || 0), 0) + 1;
}

export function appendQueueRequest(
  queue,
  lines,
  {
    raw = "",
    source = "cli",
    autoConfirm = false,
    first = false,
    ctx = null,
    maxMinutes = 1440,
    intervalSec = null,
  } = {}
) {
  if (queue.status === "needs_attention") {
    throw new FatalError(
      "The queue needs attention from a previous order. Check History, then run " +
        "node bot.js --clear-unresolved before adding more items."
    );
  }
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new FatalError("No items were supplied for the queue.");
  }

  const wasRunning = queue.status === "running";
  const isEmptyNewQueue = queue.requests.length === 0 && queue.items.length === 0;
  const starting = !wasRunning || isEmptyNewQueue;
  const now = new Date().toISOString();
  const requestSeq = nextRequestSeq(queue);
  const requestId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  let lineId = nextLineId(queue);

  // A terminal queue from an earlier run in the same session must not
  // resurrect pending items that were cancelled, expired, or stopped.
  if (!wasRunning) {
    for (const item of queue.items) {
      if (
        item.status === "pending" ||
        item.status === "in_flight" ||
        item.status === "needs_choice"
      ) {
        item.status = "cancelled";
      }
    }
  }

  queue.requests.push({
    requestId,
    seq: requestSeq,
    raw,
    source,
    autoConfirm: Boolean(autoConfirm),
    first: Boolean(first),
    createdAt: now,
  });

  for (const [index, line] of lines.entries()) {
    queue.items.push({
      lineId,
      requestId,
      requestSeq,
      itemSeq: index + 1,
      query: line.query,
      key: line.key ?? line.query.trim().replace(/\s+/g, " ").toLowerCase(),
      qty: line.qty,
      status: "pending",
      first: Boolean(first),
      autoConfirm: Boolean(autoConfirm),
      lastCheck: null,
    });
    lineId += 1;
  }

  if (queue.status !== "running") {
    queue.status = "running";
    queue.phase = "checking";
    queue.cancelRequested = false;
    queue.lastNotice = null;
    queue.lastNoticeAt = null;
    queue.notifiedNotices = [];
    queue.currentOrderNumber = null;
    queue.needsAttentionOrderNumber = null;
  }
  if (Number.isInteger(intervalSec) && intervalSec > 0) {
    queue.intervalSec = intervalSec;
  }
  if (ctx) {
    const nextDeadline = queueDeadline(ctx, maxMinutes);
    if (
      starting ||
      Date.parse(queue.deadline) <= Date.now() ||
      Date.parse(nextDeadline) > Date.parse(queue.deadline)
    ) {
      queue.deadline = nextDeadline;
    }
  }
  queue.updatedAt = now;
  return queue.requests[queue.requests.length - 1];
}

export async function enqueueQueueRequest(
  ctx,
  loginId,
  lines,
  {
    raw = "",
    source = "cli",
    autoConfirm = false,
    first = false,
    maxMinutes = 1440,
    intervalSec = null,
  } = {}
) {
  const path = queuePathFor(ctx, loginId);
  return withQueueLock(path, async () => {
    let queue = readQueueFile(path);
    if (!queue) {
      queue = createQueue(ctx, loginId, { maxMinutes, intervalSec });
    } else if (queue.loginId && loginId && queue.loginId !== loginId) {
      throw new FatalError(
        `The ${SESSION_NAMES[ctx.session]} queue belongs to a different login. ` +
          `Remove ${path} or use the matching LOGIN_ID.`
      );
    } else if (!queue.loginId && loginId) {
      queue.loginId = loginId;
    }
    const request = appendQueueRequest(queue, lines, {
      raw,
      source,
      autoConfirm,
      first,
      ctx,
      maxMinutes,
      intervalSec,
    });
    writeQueueFile(path, queue);
    return { path, queue, request };
  });
}

export function pendingQueueItems(queue) {
  return queue.items.filter((item) => item.status === "pending");
}

export function activeQueueItems(queue) {
  return queue.items.filter((item) =>
    ["pending", "in_flight", "needs_choice"].includes(item.status)
  );
}

export function needsChoiceQueueItems(queue) {
  return queue.items.filter((item) => item.status === "needs_choice");
}

export function inFlightQueueItems(queue) {
  return queue.items.filter((item) => item.status === "in_flight");
}

export function productIdentity(item) {
  return `${item.sku}_${item.pid}_${item.tb}`;
}

export function resolveQueueItem(menu, item, { first = false } = {}) {
  let matches;
  if (item.selectedName) {
    const selectedName = item.selectedName.trim().replace(/\s+/g, " ").toLowerCase();
    const byId = item.selectedProductId
      ? menu.filter((candidate) => productIdentity(candidate) === item.selectedProductId)
      : [];
    matches = byId.length
      ? byId
      : menu.filter(
          (candidate) =>
            candidate.name.trim().replace(/\s+/g, " ").toLowerCase() === selectedName
        );
  } else {
    matches = rankMenuMatches(menu, item.query);
  }

  if (matches.length === 0) {
    return { queueItem: item, result: "not_found", item: null };
  }
  if (matches.length > 1 && !first) {
    return {
      queueItem: item,
      result: "ambiguous",
      item: null,
      matchCount: matches.length,
      matches: matches.slice(0, 10),
    };
  }
  if (matches.length > 1) matches = [matches[0]];

  const match = matches[0];
  if (!match.pid || !match.sku || !match.tb) {
    return { queueItem: item, result: "invalid_item", item: match };
  }
  if (!Number.isFinite(match.price) || match.price <= 0) {
    return { queueItem: item, result: "invalid_price", item: match };
  }
  if (match.stock <= 0) {
    return { queueItem: item, result: "out_of_stock", item: match };
  }
  if (match.stock < item.qty) {
    return { queueItem: item, result: "stock_short", item: match };
  }
  return { queueItem: item, result: "available", item: match };
}

export function buildQueueChecks(resolved, at) {
  const checks = new Map();
  for (const row of resolved) {
    checks.set(row.queueItem.lineId, {
      at,
      result: row.result,
      checkedQty: row.queueItem.qty,
      matchedName: row.item?.name ?? null,
      price: row.item?.price ?? null,
      stock: row.item?.stock ?? null,
      matchCount: row.matchCount ?? null,
    });
  }
  return checks;
}

export function groupQueueCandidates(resolved, checks, { maxQty = Infinity } = {}) {
  const groups = new Map();
  for (const row of resolved) {
    if (row.result !== "available" || !row.item) continue;
    const key = productIdentity(row.item);
    if (!groups.has(key)) groups.set(key, { item: row.item, rows: [] });
    groups.get(key).rows.push(row);
  }

  const candidates = [];
  for (const group of groups.values()) {
    const qty = group.rows.reduce((sum, row) => sum + row.queueItem.qty, 0);
    if (qty > maxQty) {
      for (const row of group.rows) {
        row.result = "qty_cap";
        checks.set(row.queueItem.lineId, {
          ...checks.get(row.queueItem.lineId),
          result: "qty_cap",
        });
      }
      continue;
    }
    if (group.item.stock < qty) {
      for (const row of group.rows) {
        row.result = "stock_short";
        checks.set(row.queueItem.lineId, {
          ...checks.get(row.queueItem.lineId),
          result: "stock_short",
        });
      }
      continue;
    }
    candidates.push({
      item: group.item,
      qty,
      lineIds: group.rows.map((row) => row.queueItem.lineId),
      snapshotQty: group.rows.map((row) => [row.queueItem.lineId, row.queueItem.qty]),
    });
  }
  return candidates;
}

export function parseQueueRequest(productText, rawQty) {
  const queries = String(productText ?? "")
    .split("|")
    .map((part) => part.trim());
  if (queries.length === 0 || queries.some((part) => !part)) {
    throw new FatalError('Each "|" item needs a name.');
  }

  const qtyText = rawQty === undefined || rawQty === null ? "" : String(rawQty).trim();
  let quantities;
  if (!qtyText) {
    quantities = queries.map(() => 1);
  } else {
    const tokens = qtyText.split(",").map((part) => part.trim());
    if (tokens.some((token) => !token)) {
      throw new FatalError(`Invalid quantity list "${qtyText}".`);
    }
    quantities = tokens.map((token) => {
      if (!/^\d+$/.test(token)) {
        throw new FatalError(`Invalid quantity "${token}".`);
      }
      const value = Number(token);
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new FatalError(`Invalid quantity "${token}".`);
      }
      return value;
    });
    if (quantities.length === 1 && queries.length > 1) {
      quantities = queries.map(() => quantities[0]);
    } else if (quantities.length !== queries.length) {
      throw new FatalError(
        `Got ${quantities.length} quantities for ${queries.length} items. ` +
          "Pass one quantity per item, or one quantity for all."
      );
    }
  }

  return queries.map((query, index) => ({ query, qty: quantities[index] }));
}

function removeIfPresent(path) {
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
}

function readLiveLockOwner(path) {
  const owner = readLockFile(path);
  if (owner?.pid && isProcessAlive(owner.pid)) return owner;
  return null;
}

/**
 * One-time local reset requested for the queue upgrade. It removes previous
 * order state, QR files, queues, and the legacy job file. The Telegram update
 * cursor is deliberately preserved so old commands cannot be replayed.
 */
export function performOneTimeReset() {
  if (process.env.FOODPARK_SKIP_RESET === "1") {
    return { performed: false, reason: "disabled" };
  }
  if (existsSync(RESET_MARKER)) {
    return { performed: false, reason: "already-done" };
  }

  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  let fd;
  try {
    fd = openSync(RESET_LOCK, "wx", 0o600);
    writeFileSync(
      fd,
      `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`
    );
  } catch (err) {
    if (err.code === "EEXIST") {
      const owner = readLockFile(RESET_LOCK);
      if (owner?.pid && isProcessAlive(owner.pid)) {
        return { performed: false, reason: "in-progress" };
      }
      try {
        unlinkSync(RESET_LOCK);
      } catch {
        /* ignore */
      }
      return performOneTimeReset();
    }
    throw new FatalError(`Could not start the one-time reset: ${err.message}`);
  }

  try {
    const orderOwner = readLiveLockOwner(fileURLToPath(new URL(".lock", ORDERS_DIR)));
    const daemonOwner = readLiveLockOwner(DAEMON_LOCK);
    if (orderOwner || daemonOwner) {
      const pid = orderOwner?.pid ?? daemonOwner?.pid;
      throw new FatalError(
        `Another FoodPark process is running (PID ${pid}). Stop it before the ` +
          "one-time queue reset can run."
      );
    }

    const ordersPath = fileURLToPath(ORDERS_DIR);
    if (existsSync(ordersPath)) {
      for (const name of readdirSync(ordersPath)) {
        rmSync(join(ordersPath, name), { recursive: true, force: true });
      }
    }
    removeIfPresent(QUEUES_DIR);
    removeIfPresent(join(STATE_DIR, "job.json"));
    for (const name of readdirSync(STATE_DIR)) {
      if (name.startsWith("job.json.tmp-")) {
        removeIfPresent(join(STATE_DIR, name));
      }
    }
    writeFileSync(
      RESET_MARKER,
      `${JSON.stringify(
        { version: QUEUE_VERSION, resetAt: new Date().toISOString() },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
    return { performed: true };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
    if (readLockFile(RESET_LOCK)?.pid === process.pid) {
      try {
        unlinkSync(RESET_LOCK);
      } catch {
        /* ignore */
      }
    }
  }
}
