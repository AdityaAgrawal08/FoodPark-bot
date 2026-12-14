#!/usr/bin/env node
/**
 * FoodParkCC Telegram daemon.
 *
 * One long-running process: polls Telegram with outbound long polling (no
 * webhook, no public port), keeps one order job, checks only the pending items
 * every INTERVAL seconds, orders the available subset in one payment per
 * round, and replies with text only. It never fetches or sends the order QR.
 *
 * /order while a job is running appends to the same job.
 */

import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve as resolvePath, join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  openSync,
  closeSync,
  unlinkSync,
  renameSync,
  statSync,
} from "node:fs";
import {
  SESSION_NAMES,
  FatalError,
  RetryableError,
  clock,
  round2,
  money,
  envValue,
  getCredentials,
  resolveContext,
  ensureSession,
  getMenu,
  rankMenuMatches,
  getBalance,
  readOrderState,
  writeOrderState,
  evaluateGuard,
  acquireLock,
  releaseLock,
  isOrderLockHeld,
  isProcessAlive,
  getOrderNumber,
  buildOrderPayload,
  insertOrder,
  payOrder,
  isNonRetryable,
} from "./foodpark.js";

const STARTED_AT = Date.now();
const JOB_VERSION = 1;
const TERMINAL_STATUSES = new Set([
  "completed",
  "cancelled",
  "expired",
  "failed",
  "blocked",
  "needs_attention",
]);

const NOTICE_TEXT = {
  credentials_missing: "Set LOGIN_ID and PIN in .env; the job was stopped.",
  login_failed: "Login failed. Check LOGIN_ID/PIN in .env; the job was stopped.",
  guard_blocked: "This session already has a paid order. Nothing was ordered.",
  menu_unavailable: "The menu is unavailable; still waiting.",
  menu_empty: "The menu is empty (the session may not have started); still waiting.",
  wallet_unavailable: "The wallet balance could not be checked; nothing was ordered.",
  wallet_insufficient: "The wallet balance is below the order total; nothing was ordered.",
  price_cap: "The available order total is above the configured MAX_TOTAL; nothing was ordered.",
  cannot_start_lock: "Another bot process is already running; the job was not started.",
  external_bot_running: "Another bot process is already running; the job is blocked.",
  order_number_failed: "Could not reserve an order number; nothing was ordered, still trying.",
  insert_or_payment_failed: "An order may exist but was not paid. The bot will NOT retry.",
  interrupted: "An order attempt was interrupted. The bot will NOT retry.",
  guard_state_failed: "Payment succeeded but the local paid-order guard could not be saved. Do not start another job. Check orders/ and History.",
  state_unreadable: "The saved order state is unreadable. Nothing was ordered.",
  order_number_failed_stopped: "Could not reserve an order number; the job was stopped.",
  menu_failed: "The menu request was rejected; the job was stopped.",
};

const RESULT_LABELS = {
  available: "available",
  out_of_stock: "out of stock",
  stock_short: "not enough stock",
  not_found: "not on the menu",
  ambiguous: "ambiguous name",
  invalid_item: "invalid menu item",
  qty_cap: "quantity cap",
};

// ---------------------------------------------------------------------------
// Configuration (fail closed on anything security-relevant)
// ---------------------------------------------------------------------------

function intConfig(key, fallback, min, max) {
  const raw = envValue(key);
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new FatalError(`Invalid ${key}="${raw}" (expected ${min}-${max}).`);
  }
  return value;
}

function loadConfig() {
  const token = String(envValue("TELEGRAM_BOT_TOKEN") ?? "").trim();
  const chatId = String(envValue("TELEGRAM_CHAT_ID") ?? "").trim();
  const allowedRaw = String(envValue("TELEGRAM_ALLOWED_USER_IDS") ?? "").trim();

  if (!token) throw new FatalError("Set TELEGRAM_BOT_TOKEN in .env.");
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new FatalError("TELEGRAM_BOT_TOKEN has an invalid format.");
  }
  if (!/^\d+$/.test(chatId)) {
    throw new FatalError(
      "Set TELEGRAM_CHAT_ID to your numeric private chat ID (fail closed)."
    );
  }

  const allowedUsers = new Set(
    allowedRaw
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
  );
  if (allowedUsers.size === 0) {
    throw new FatalError("Set TELEGRAM_ALLOWED_USER_IDS (comma-separated user IDs).");
  }
  for (const id of allowedUsers) {
    if (!/^\d+$/.test(id)) {
      throw new FatalError("TELEGRAM_ALLOWED_USER_IDS must be numeric user IDs.");
    }
  }

  const apiBase = String(envValue("TELEGRAM_API_BASE") || "https://api.telegram.org")
    .trim()
    .replace(/\/+$/, "");
  let apiUrl;
  try {
    apiUrl = new URL(apiBase);
  } catch {
    throw new FatalError("TELEGRAM_API_BASE is not a valid URL.");
  }
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(apiUrl.hostname);
  if (apiUrl.protocol !== "https:" && !(apiUrl.protocol === "http:" && loopback)) {
    throw new FatalError("TELEGRAM_API_BASE must use HTTPS (HTTP only for loopback tests).");
  }

  return {
    token,
    chatId,
    allowedUsers,
    apiBase,
    intervalSec: intConfig("INTERVAL", 10, 1, 3600),
    maxItems: intConfig("MAX_ITEMS", 8, 1, 32),
    maxQty: intConfig("MAX_QTY", 10, 1, 100),
    maxPendingQty: intConfig("MAX_PENDING_QTY", 20, 1, 1000),
    maxTotal: intConfig("MAX_TOTAL", 500, 1, 100000),
    jobMaxMinutes: intConfig("JOB_MAX_MINUTES", 120, 1, 1440),
    cooldownMinutes: intConfig("COOLDOWN_MINUTES", 0, 0, 10080),
    pollTimeoutSec: 25,
  };
}

const CFG = loadConfig();

// ---------------------------------------------------------------------------
// Paths and atomic state files
// ---------------------------------------------------------------------------

const STATE_DIR = process.env.FOODPARK_STATE_DIR
  ? resolvePath(process.env.FOODPARK_STATE_DIR)
  : fileURLToPath(new URL("./state/", import.meta.url));
const JOB_PATH = join(STATE_DIR, "job.json");
const TELEGRAM_STATE_PATH = join(STATE_DIR, "telegram.json");
const OUTBOX_PATH = join(STATE_DIR, "outbox.json");
const DAEMON_LOCK_PATH = join(STATE_DIR, "daemon.lock");

function readJsonFile(path, fallback) {
  try {
    const text = readFileSync(path, "utf8");
    if (!text.trim()) return fallback;
    return JSON.parse(text);
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw new FatalError(
      `Could not read ${path}: ${err.message}. Inspect or remove that file, then restart.`
    );
  }
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Daemon lock
// ---------------------------------------------------------------------------

let daemonLockHeld = false;

function readDaemonLockOwner() {
  try {
    return JSON.parse(readFileSync(DAEMON_LOCK_PATH, "utf8"));
  } catch {
    return null;
  }
}

function releaseDaemonLock() {
  if (!daemonLockHeld) return;
  daemonLockHeld = false;
  try {
    const owner = JSON.parse(readFileSync(DAEMON_LOCK_PATH, "utf8"));
    if (owner?.pid !== process.pid) return;
    unlinkSync(DAEMON_LOCK_PATH);
  } catch {
    /* already gone */
  }
}

function acquireDaemonLock() {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(DAEMON_LOCK_PATH, "wx", 0o600);
    } catch (err) {
      if (err.code !== "EEXIST") {
        throw new FatalError(`Could not create ${DAEMON_LOCK_PATH}: ${err.message}`);
      }
      const owner = readDaemonLockOwner();
      if (owner && isProcessAlive(owner.pid)) {
        throw new FatalError(
          `Another Telegram daemon is already running (PID ${owner.pid}).`
        );
      }
      if (!owner) {
        let ageMs = Infinity;
        try {
          ageMs = Date.now() - statSync(DAEMON_LOCK_PATH).mtimeMs;
        } catch {
          /* vanished */
        }
        if (ageMs < 10_000) {
          throw new FatalError("The daemon lock is being created; try again.");
        }
      }
      try {
        unlinkSync(DAEMON_LOCK_PATH);
      } catch {
        /* someone else cleaned it */
      }
      continue;
    }

    try {
      writeFileSync(
        fd,
        `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`
      );
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      try {
        unlinkSync(DAEMON_LOCK_PATH);
      } catch {
        /* ignore */
      }
      throw new FatalError(`Could not write ${DAEMON_LOCK_PATH}: ${err.message}`);
    }
    closeSync(fd);
    daemonLockHeld = true;
    return;
  }

  throw new FatalError(`Could not acquire ${DAEMON_LOCK_PATH}.`);
}

// ---------------------------------------------------------------------------
// Job state and mutex
// ---------------------------------------------------------------------------

let jobCache = null;
let keyLock = Promise.resolve();

function withJobLock(fn) {
  const run = keyLock.then(fn, fn);
  keyLock = run.then(
    () => {},
    () => {}
  );
  return run;
}

function validateJob(job) {
  if (!job || typeof job !== "object" || Array.isArray(job)) {
    throw new FatalError("state/job.json is not a job object.");
  }
  if (typeof job.jobId !== "string" || !job.jobId) {
    throw new FatalError("state/job.json has no jobId.");
  }
  if (job.status !== "running" && !TERMINAL_STATUSES.has(job.status)) {
    throw new FatalError(`state/job.json has an unknown status "${job.status}".`);
  }
  if (!["checking", "ordering", "paying"].includes(job.phase)) {
    throw new FatalError(`state/job.json has an unknown phase "${job.phase}".`);
  }
  if (!Array.isArray(job.items)) {
    throw new FatalError("state/job.json has no items array.");
  }
  const seen = new Set();
  for (const item of job.items) {
    if (!Number.isInteger(item.lineId) || seen.has(item.lineId)) {
      throw new FatalError("state/job.json has invalid line IDs.");
    }
    seen.add(item.lineId);
    if (typeof item.query !== "string" || !item.query.trim()) {
      throw new FatalError("state/job.json has an empty item query.");
    }
    if (typeof item.key !== "string" || !item.key) {
      throw new FatalError("state/job.json has an item without a key.");
    }
    if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > 1000) {
      throw new FatalError("state/job.json has an invalid quantity.");
    }
    if (!["pending", "in_flight", "ordered", "needs_choice"].includes(item.status)) {
      throw new FatalError("state/job.json has an invalid item status.");
    }
    if (item.status === "needs_choice" && !Array.isArray(item.choices)) {
      item.choices = [];
    }
    if (
      item.selectedName !== undefined &&
      item.selectedName !== null &&
      (typeof item.selectedName !== "string" || !item.selectedName.trim())
    ) {
      throw new FatalError("state/job.json has an invalid selected item name.");
    }
    if (
      item.selectedProductId !== undefined &&
      item.selectedProductId !== null &&
      typeof item.selectedProductId !== "string"
    ) {
      throw new FatalError("state/job.json has an invalid selected product ID.");
    }
  }
  if (!Number.isFinite(Date.parse(job.deadline))) {
    throw new FatalError("state/job.json has an invalid deadline.");
  }
  if (job.status === "running" && !Number.isInteger(job.intervalSec)) {
    throw new FatalError("state/job.json has no interval.");
  }
  if (!Array.isArray(job.payments)) job.payments = [];
  if (!Array.isArray(job.notifiedNotices)) job.notifiedNotices = [];
  if (typeof job.cancelRequested !== "boolean") job.cancelRequested = false;
  return job;
}

function loadJob() {
  const job = readJsonFile(JOB_PATH, null);
  jobCache = job ? validateJob(job) : null;
  return jobCache;
}

function saveJob(job) {
  job.updatedAt = new Date().toISOString();
  writeJsonAtomic(JOB_PATH, job);
  jobCache = job;
}

function activePendingItems(job) {
  return job.items.filter(
    (item) =>
      item.status === "pending" ||
      item.status === "in_flight" ||
      item.status === "needs_choice"
  );
}

function pendingItems(job) {
  return job.items.filter((item) => item.status === "pending");
}

function needsChoiceItems(job) {
  return job.items.filter((item) => item.status === "needs_choice");
}

function displayItemName(item) {
  if (
    item.selectedName &&
    normalizeItemName(item.selectedName) !== item.key
  ) {
    return `${item.query} → ${item.selectedName}`;
  }
  return item.query;
}

function formatItemList(items) {
  return items.map((item) => `${displayItemName(item)} x${item.qty}`).join(", ");
}

function formatWaitingLines(items) {
  return items
    .map(
      (item) =>
        `- [line ${item.lineId}] ${displayItemName(item)} x${item.qty}`
    )
    .join("\n");
}

function formatChoiceOption(choice, index) {
  return (
    `${index + 1}. ${cleanMenuName(choice.name)} — ${money(Number(choice.price) || 0)} ` +
    `(${formatStock(choice.stock)})`
  );
}

function formatStock(stock) {
  if (!Number.isFinite(stock)) return "availability unknown";
  if (stock <= 0) return "out of stock";
  if (stock < 999) return `${stock} left`;
  return "available";
}

function formatPending(job) {
  const pending = pendingItems(job);
  return pending.length ? formatItemList(pending) : "none";
}

function formatActivePending(job) {
  const active = activePendingItems(job);
  return active.length ? formatItemList(active) : "none";
}

function newJob(lines) {
  const now = new Date();
  const stamp = now
    .toLocaleString("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
    .replace(/[^0-9]/g, "");
  const job = {
    version: JOB_VERSION,
    jobId: `${stamp}-${randomBytes(3).toString("hex")}`,
    status: "running",
    phase: "checking",
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    deadline: new Date(
      now.getTime() + CFG.jobMaxMinutes * 60_000
    ).toISOString(),
    intervalSec: CFG.intervalSec,
    items: lines.map((line, index) => ({
      lineId: index + 1,
      query: line.query,
      key: line.key,
      qty: line.qty,
      status: "pending",
      lastCheck: null,
    })),
    payments: [],
    lastNotice: null,
    lastNoticeAt: null,
    notifiedNotices: [],
    lastRoundAt: null,
    cancelRequested: false,
    currentOrderNumber: null,
    needsAttentionOrderNumber: null,
  };
  return job;
}

// ---------------------------------------------------------------------------
// Order parser
// ---------------------------------------------------------------------------

function normalizeItemName(value) {
  return String(value).trim().replace(/\s+/g, " ").toLowerCase();
}

function tokenizeSegment(segment) {
  const tokens = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;

  for (const ch of segment) {
    if (ch === '"') {
      if (!inQuotes && current.length > 0) {
        throw new Error("Quotes must start at the beginning of an item name.");
      }
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken || current.length > 0) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inQuotes) throw new Error("Unclosed quote in the item name.");
  if (hasToken || current.length > 0) tokens.push(current);
  return tokens;
}

export function parseOrderCommand(args) {
  const text = String(args ?? "").trim();
  if (!text) {
    throw new Error("Usage: /order item qty, item qty");
  }
  if (text.length > 1000) {
    throw new Error("The order text is too long.");
  }

  const segments = text.split(/,|\r?\n/);
  if (segments.length > 32) {
    throw new Error("Too many entries in one /order command.");
  }

  const merged = new Map();
  for (const raw of segments) {
    const segment = raw.trim();
    if (!segment) throw new Error("Empty item in the list.");

    const tokens = tokenizeSegment(segment);
    if (tokens.length < 2) {
      throw new Error(`"${segment}" needs a quantity at the end.`);
    }

    const qtyToken = tokens[tokens.length - 1];
    if (!/^[1-9]\d*$/.test(qtyToken)) {
      throw new Error(`"${qtyToken}" is not a valid quantity in "${segment}".`);
    }
    const qty = Number(qtyToken);
    if (qty > CFG.maxQty) {
      throw new Error(`Quantity ${qty} exceeds MAX_QTY=${CFG.maxQty}.`);
    }

    const name = tokens.slice(0, -1).join(" ").trim();
    if (!name) throw new Error("An item name is empty.");
    if (name.length > 80) throw new Error("An item name is longer than 80 characters.");
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      throw new Error("An item name contains control characters.");
    }

    const key = normalizeItemName(name);
    const existing = merged.get(key);
    if (existing) {
      existing.qty += qty;
      if (existing.qty > CFG.maxQty) {
        throw new Error(`Merged quantity for "${existing.query}" exceeds MAX_QTY=${CFG.maxQty}.`);
      }
    } else {
      merged.set(key, { query: name, key, qty });
    }
  }

  const lines = [...merged.values()];
  if (lines.length > CFG.maxItems) {
    throw new Error(`At most ${CFG.maxItems} different items are allowed.`);
  }
  return lines;
}

function validateJobCaps(items) {
  if (items.length > CFG.maxItems) {
    throw new Error(`At most ${CFG.maxItems} pending items are allowed.`);
  }
  let totalQty = 0;
  for (const item of items) {
    if (!Number.isInteger(item.qty) || item.qty < 1) {
      throw new Error("Invalid item quantity.");
    }
    if (item.qty > CFG.maxQty) {
      throw new Error(`Quantity for "${item.query}" exceeds MAX_QTY=${CFG.maxQty}.`);
    }
    totalQty += item.qty;
  }
  if (totalQty > CFG.maxPendingQty) {
    throw new Error(`Total pending quantity exceeds MAX_PENDING_QTY=${CFG.maxPendingQty}.`);
  }
}

// ---------------------------------------------------------------------------
// Telegram API, authorization, outbox
// ---------------------------------------------------------------------------

function telegramUrl(method) {
  return `${CFG.apiBase}/bot${CFG.token}/${method}`;
}

async function telegramCall(method, payload, timeoutMs = 15_000) {
  let res;
  try {
    res = await fetch(telegramUrl(method), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    const err = new Error(`Telegram ${method} network error`);
    err.retryable = true;
    throw err;
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }

  if (!res.ok || !data?.ok) {
    const err = new Error(
      `Telegram ${method} failed (HTTP ${res.status}` +
        `${data?.error_code ? `, ${data.error_code}` : ""})` +
        `${data?.description ? `: ${String(data.description).slice(0, 120)}` : ""}`
    );
    err.code = data?.error_code ?? res.status;
    err.retryAfter = data?.parameters?.retry_after;
    err.retryable = !(err.code >= 400 && err.code < 500 && err.code !== 429);
    throw err;
  }
  return data.result;
}

function isAuthorized(message) {
  if (!message || !message.chat || !message.from) return false;
  if (message.chat.type !== "private") return false;
  if (message.from.is_bot) return false;
  if (String(message.chat.id) !== CFG.chatId) return false;
  if (String(message.from.id) !== CFG.chatId) return false;
  if (!CFG.allowedUsers.has(String(message.from.id))) return false;
  return true;
}

function chunkText(text) {
  const chunks = [];
  let rest = String(text);
  while (rest.length > 3900) {
    let cut = rest.lastIndexOf("\n", 3900);
    if (cut < 1000) cut = 3900;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function sendChunkRaw(text) {
  await telegramCall("sendMessage", {
    chat_id: CFG.chatId,
    text,
    disable_web_page_preview: true,
  });
}

function readOutbox() {
  const value = readJsonFile(OUTBOX_PATH, []);
  return Array.isArray(value) ? value : [];
}

function writeOutbox(entries) {
  writeJsonAtomic(OUTBOX_PATH, entries.slice(-100));
}

async function enqueueOwnerMessage(text) {
  const entries = readOutbox();
  entries.push({ text: String(text), createdAt: new Date().toISOString() });
  writeOutbox(entries);
}

async function sendOwnerMessage(text) {
  for (const chunk of chunkText(text)) {
    try {
      await sendChunkRaw(chunk);
    } catch (err) {
      log(`Could not send Telegram message: ${err.message}`);
      if (!err.retryable) return;
      try {
        await enqueueOwnerMessage(chunk);
      } catch (queueErr) {
        log(`Could not write the Telegram outbox: ${queueErr.message}`);
      }
    }
  }
}

async function flushOutbox() {
  const entries = readOutbox();
  if (entries.length === 0) return;

  const remaining = [];
  let sent = 0;
  for (const entry of entries) {
    if (sent >= 5) {
      remaining.push(entry);
      continue;
    }
    try {
      await sendChunkRaw(entry.text);
      sent += 1;
    } catch (err) {
      if (err.retryable) {
        remaining.push(entry);
      } else {
        log(`Dropped an undeliverable Telegram message: ${err.message}`);
      }
    }
  }

  if (remaining.length !== entries.length) writeOutbox(remaining);
}

function readTelegramState() {
  const value = readJsonFile(TELEGRAM_STATE_PATH, { lastUpdateId: null });
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FatalError("state/telegram.json is corrupt; remove it and restart.");
  }
  const lastUpdateId = value.lastUpdateId;
  if (
    lastUpdateId !== null &&
    lastUpdateId !== undefined &&
    (!Number.isInteger(lastUpdateId) || lastUpdateId < 0)
  ) {
    throw new FatalError("state/telegram.json is corrupt; remove it and restart.");
  }
  return { lastUpdateId: lastUpdateId ?? null };
}

function writeTelegramState(lastUpdateId) {
  writeJsonAtomic(TELEGRAM_STATE_PATH, { lastUpdateId });
}

// ---------------------------------------------------------------------------
// Job transitions
// ---------------------------------------------------------------------------

async function transitionJob(jobId, updater) {
  return withJobLock(async () => {
    const job = jobCache;
    if (!job || job.jobId !== jobId || job.status !== "running") {
      return { changed: false, status: job?.status ?? null };
    }
    const result = updater(job) ?? {};
    if (result.save !== false) saveJob(job);
    return { changed: true, ...result, status: job.status };
  });
}

async function finishJob(jobId, status, notice, extra = {}) {
  return transitionJob(jobId, (job) => {
    job.status = status;
    job.phase = "checking";
    job.cancelRequested = false;
    job.lastNotice = notice;
    job.lastNoticeAt = new Date().toISOString();
    Object.assign(job, extra);
    releaseLock();
    return {};
  });
}

async function recordNotice(jobId, key, text, extra = {}) {
  return withJobLock(async () => {
    const job = jobCache;
    if (!job || job.jobId !== jobId || job.status !== "running") {
      return { message: null };
    }
    job.lastNotice = key;
    job.lastNoticeAt = new Date().toISOString();
    job.lastRoundAt = new Date().toISOString();
    Object.assign(job, extra);
    let message = null;
    if (text && !job.notifiedNotices.includes(key)) {
      job.notifiedNotices.push(key);
      if (job.notifiedNotices.length > 20) job.notifiedNotices.shift();
      message = text;
    }
    saveJob(job);
    return { message };
  });
}

// ---------------------------------------------------------------------------
// Availability and ordering
// ---------------------------------------------------------------------------

function productIdentity(item) {
  return `${item.sku}_${item.pid}_${item.tb}`;
}

function resolveLine(menu, line) {
  let matches;
  if (line.selectedName) {
    const selectedName = normalizeItemName(line.selectedName);
    const byId = line.selectedProductId
      ? menu.filter(
          (item) => productIdentity(item) === line.selectedProductId
        )
      : [];
    matches = byId.length
      ? byId
      : menu.filter((item) => normalizeItemName(item.name) === selectedName);
  } else {
    matches = rankMenuMatches(menu, line.query);
  }

  if (matches.length === 0) {
    return { line, result: "not_found", item: null };
  }
  if (matches.length > 1) {
    return {
      line,
      result: "ambiguous",
      item: null,
      matchCount: matches.length,
      matches: matches.slice(0, 10),
    };
  }

  const item = matches[0];
  if (!item.pid || !item.sku || !item.tb) {
    return { line, result: "invalid_item", item };
  }
  if (!Number.isFinite(item.price) || item.price <= 0) {
    return { line, result: "invalid_item", item };
  }
  if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > CFG.maxQty) {
    return { line, result: "qty_cap", item };
  }
  if (item.stock <= 0) {
    return { line, result: "out_of_stock", item };
  }
  if (item.stock < line.qty) {
    return { line, result: "stock_short", item };
  }
  return { line, result: "available", item };
}

function buildChecks(resolved, at) {
  const checks = new Map();
  for (const row of resolved) {
    checks.set(row.line.lineId, {
      at,
      result: row.result,
      checkedQty: row.line.qty,
      matchedName: row.item?.name ?? null,
      price: row.item?.price ?? null,
      stock: row.item?.stock ?? null,
      matchCount: row.matchCount ?? null,
    });
  }
  return checks;
}

async function saveChecks(jobId, checks) {
  await transitionJob(jobId, (job) => {
    for (const item of job.items) {
      if (checks.has(item.lineId)) item.lastCheck = checks.get(item.lineId);
    }
    job.lastRoundAt = new Date().toISOString();
  });
}

async function markNeedsChoice(jobId, rows) {
  return withJobLock(async () => {
    const job = jobCache;
    if (!job || job.jobId !== jobId || job.status !== "running") return [];

    const changed = [];
    for (const row of rows) {
      const item = job.items.find((entry) => entry.lineId === row.line.lineId);
      if (!item || item.status !== "pending") continue;
      const choices = (row.matches ?? []).slice(0, 10).map((match) => ({
        name: match.name,
        price: match.price,
        stock: match.stock,
        productId: productIdentity(match),
      }));
      if (!choices.length) continue;

      const totalMatches = row.matchCount ?? choices.length;
      item.status = "needs_choice";
      item.choices = choices;
      item.lastCheck = {
        at: new Date().toISOString(),
        result: "ambiguous",
        checkedQty: item.qty,
        matchedName: null,
        price: null,
        stock: null,
        matchCount: totalMatches,
      };
      changed.push({ item, totalMatches });
    }

    if (!changed.length) return [];

    const waitingCount = needsChoiceItems(job).length;
    const messages = changed.map(({ item, totalMatches }) => {
      const lines = [
        `"${item.query}" matches ${totalMatches} item(s)` +
          `${totalMatches > item.choices.length ? ` (showing ${item.choices.length})` : ""}:`,
      ];
      item.choices.forEach((choice, index) => {
        lines.push(formatChoiceOption(choice, index));
      });
      lines.push(
        waitingCount > 1
          ? `Reply /choose ${item.lineId} <number> for this item.`
          : "Reply /choose <number> to select one."
      );
      return lines.join("\n");
    });

    saveJob(job);
    return messages;
  });
}

function groupAvailable(resolved, checks) {
  const groups = new Map();
  for (const row of resolved) {
    if (row.result !== "available" || !row.item) continue;
    const key = productIdentity(row.item);
    if (!groups.has(key)) groups.set(key, { item: row.item, rows: [] });
    groups.get(key).rows.push(row);
  }

  const candidates = [];
  for (const group of groups.values()) {
    const qty = group.rows.reduce((sum, row) => sum + row.line.qty, 0);
    if (qty > CFG.maxQty) {
      for (const row of group.rows) {
        row.result = "qty_cap";
        checks.set(row.line.lineId, {
          ...checks.get(row.line.lineId),
          result: "qty_cap",
        });
      }
      continue;
    }
    if (group.item.stock < qty) {
      for (const row of group.rows) {
        row.result = "stock_short";
        checks.set(row.line.lineId, {
          ...checks.get(row.line.lineId),
          result: "stock_short",
        });
      }
      continue;
    }
    candidates.push({
      item: group.item,
      qty,
      lineIds: group.rows.map((row) => row.line.lineId),
      snapshotQty: group.rows.map((row) => [row.line.lineId, row.line.qty]),
    });
  }
  return candidates;
}

async function commitOrder(jobId, candidates) {
  return withJobLock(async () => {
    const job = jobCache;
    if (!job || job.jobId !== jobId || job.status !== "running") {
      return { ok: false, reason: "not_running" };
    }
    if (job.phase !== "checking") return { ok: false, reason: "not_checking" };
    if (job.cancelRequested) return { ok: false, reason: "cancel" };
    if (Date.now() >= Date.parse(job.deadline)) {
      return { ok: false, reason: "deadline" };
    }

    const selected = [];
    for (const candidate of candidates) {
      let unchanged = true;
      for (const [lineId, qty] of candidate.snapshotQty) {
        const item = job.items.find((entry) => entry.lineId === lineId);
        if (!item || item.status !== "pending" || item.qty !== qty) {
          unchanged = false;
          break;
        }
      }
      if (!unchanged) return { ok: false, reason: "changed" };
      selected.push(candidate);
    }

    const total = round2(
      selected.reduce((sum, candidate) => sum + candidate.item.price * candidate.qty, 0)
    );
    if (total > CFG.maxTotal) {
      return { ok: false, reason: "price_cap", total };
    }

    for (const candidate of selected) {
      for (const lineId of candidate.lineIds) {
        const item = job.items.find((entry) => entry.lineId === lineId);
        item.status = "in_flight";
      }
    }
    job.phase = "ordering";
    job.currentOrderNumber = null;
    saveJob(job);
    return { ok: true, total, candidates: selected };
  });
}

async function recordOrderNumber(jobId, orderNumber) {
  return withJobLock(async () => {
    const job = jobCache;
    if (!job || job.jobId !== jobId || job.status !== "running") return false;
    job.currentOrderNumber = orderNumber;
    saveJob(job);
    return true;
  });
}

async function markPaying(jobId) {
  return withJobLock(async () => {
    const job = jobCache;
    if (!job || job.jobId !== jobId || job.status !== "running") return false;
    job.phase = "paying";
    saveJob(job);
    return true;
  });
}

async function releaseOrderItems(jobId, notice) {
  return transitionJob(jobId, (job) => {
    for (const item of job.items) {
      if (item.status === "in_flight") item.status = "pending";
    }
    job.phase = "checking";
    job.currentOrderNumber = null;
    job.lastNotice = notice;
    job.lastNoticeAt = new Date().toISOString();
  });
}

async function markPaid(jobId, orderNumber, candidates, total, ctx, session) {
  return withJobLock(async () => {
    const job = jobCache;
    if (!job || job.jobId !== jobId || job.status !== "running") {
      return { updated: false, remaining: 0, pending: "unknown" };
    }

    const lineIds = candidates.flatMap((candidate) => candidate.lineIds);
    const paidAt = new Date().toISOString();
    for (const item of job.items) {
      if (lineIds.includes(item.lineId)) {
        item.status = "ordered";
        item.orderNumber = orderNumber;
        item.orderedAt = paidAt;
      }
    }

    const items = candidates.map((candidate) => ({
      name: candidate.item.name,
      qty: candidate.qty,
      price: candidate.item.price,
      lineIds: candidate.lineIds,
    }));
    job.payments.push({ orderNumber, items, total, paidAt });
    job.phase = "checking";
    job.currentOrderNumber = null;
    job.lastNotice = null;
    job.lastNoticeAt = null;
    job.notifiedNotices = [];
    job.lastRoundAt = paidAt;

    const remaining = activePendingItems(job).length;
    const waiting = needsChoiceItems(job);
    if (remaining === 0) {
      job.status = "completed";
      releaseLock();
    }
    saveJob(job);

    return {
      updated: true,
      remaining,
      pending: formatPending(job),
      waiting: waiting.length,
      waitingItems: formatItemList(waiting),
      items,
      completed: remaining === 0,
    };
  });
}

async function markNeedsAttention(jobId, orderNumber, notice) {
  return withJobLock(async () => {
    const job = jobCache;
    if (!job || job.jobId !== jobId || job.status !== "running") return false;
    job.status = "needs_attention";
    job.phase = "checking";
    job.cancelRequested = false;
    job.lastNotice = notice;
    job.lastNoticeAt = new Date().toISOString();
    job.needsAttentionOrderNumber = orderNumber ?? job.currentOrderNumber ?? null;
    releaseLock();
    saveJob(job);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

let engineWake = null;
let wakePending = false;

function wakeEngine() {
  wakePending = true;
  if (engineWake) {
    const resolve = engineWake;
    engineWake = null;
    resolve();
  }
}

function waitForEngine(ms) {
  if (wakePending) {
    wakePending = false;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      if (engineWake === done) engineWake = null;
      resolve();
    };
    if (ms !== null) timer = setTimeout(done, Math.max(0, ms));
    engineWake = done;
  });
}

function waitFrom(startedAt, intervalSec) {
  return Math.max(0, intervalSec * 1000 - (Date.now() - startedAt));
}

async function engineIteration() {
  const startedAt = Date.now();
  const snap = await withJobLock(async () => {
    const job = jobCache;
    if (!job || job.status !== "running") return { idle: true };

    if (Date.parse(job.deadline) <= Date.now()) {
      job.status = "expired";
      job.phase = "checking";
      job.cancelRequested = false;
      job.lastNotice = "deadline_reached";
      job.lastNoticeAt = new Date().toISOString();
      releaseLock();
      saveJob(job);
      return {
        messages: ["Job expired before all items were ordered. Pending items were not ordered."],
      };
    }

    if (job.cancelRequested) {
      job.status = "cancelled";
      job.phase = "checking";
      job.cancelRequested = false;
      job.lastNotice = "cancelled";
      job.lastNoticeAt = new Date().toISOString();
      releaseLock();
      saveJob(job);
      return {
        messages: [
          `Job cancelled. Pending items were not ordered: ${formatActivePending(job)}.`,
        ],
      };
    }

    if (job.phase !== "checking") {
      // A persisted ordering/paying phase must never be retried.
      job.status = "needs_attention";
      job.phase = "checking";
      job.needsAttentionOrderNumber = job.currentOrderNumber ?? null;
      job.lastNotice = "interrupted";
      job.lastNoticeAt = new Date().toISOString();
      releaseLock();
      saveJob(job);
      return {
        messages: [
          job.needsAttentionOrderNumber
            ? `Order ${job.needsAttentionOrderNumber} may exist but did not finish. Check History; the bot will not retry.`
            : "An order attempt was interrupted before an order number was recorded. Check History; the bot will not retry.",
        ],
      };
    }

    if (!isOrderLockHeld()) {
      try {
        acquireLock();
      } catch (err) {
        log(`Order lock not available: ${err.message}`);
        job.status = "blocked";
        job.phase = "checking";
        job.lastNotice = "external_bot_running";
        job.lastNoticeAt = new Date().toISOString();
        saveJob(job);
        return {
          messages: ["Another bot process is running. This job is blocked; nothing was ordered."],
        };
      }
    }

    const pending = pendingItems(job);
    if (pending.length === 0) {
      if (needsChoiceItems(job).length > 0) {
        return {
          waitOnly: true,
          waitMs: Math.max(0, Date.parse(job.deadline) - Date.now()),
        };
      }
      job.status = "completed";
      job.phase = "checking";
      releaseLock();
      saveJob(job);
      return { messages: ["Job complete: all items were ordered."] };
    }

    return {
      jobId: job.jobId,
      intervalSec: job.intervalSec,
      pending: pending.map((item) => ({
        lineId: item.lineId,
        query: item.query,
        key: item.key,
        qty: item.qty,
        selectedName: item.selectedName ?? null,
        selectedProductId: item.selectedProductId ?? null,
      })),
      deadline: job.deadline,
    };
  });

  if (snap.idle) return { idle: true, waitMs: null };
  if (snap.waitOnly) return { waitMs: snap.waitMs };
  if (snap.messages) return { messages: snap.messages, waitMs: 0 };

  const jobId = snap.jobId;
  const creds = getCredentials();
  if (!creds.loginId || !creds.pin) {
    await finishJob(jobId, "failed", "credentials_missing");
    return {
      messages: [NOTICE_TEXT.credentials_missing],
      waitMs: 0,
    };
  }

  let ctx;
  let session;
  try {
    ctx = resolveContext();
    session = await ensureSession(creds.loginId, creds.pin);
  } catch (err) {
    log(`Login/API error: ${err.message}`);
    if (isNonRetryable(err)) {
      await finishJob(jobId, "failed", "login_failed");
      return { messages: [NOTICE_TEXT.login_failed], waitMs: 0 };
    }
    const notice = await recordNotice(jobId, "login_unreachable", null);
    return { messages: notice.message ? [notice.message] : [], waitMs: waitFrom(startedAt, snap.intervalSec) };
  }

  let guard;
  try {
    guard = evaluateGuard(
      readOrderState()?.lastOrder,
      ctx,
      session.regNo,
      CFG.cooldownMinutes,
      jobId
    );
  } catch (err) {
    log(`Order state error: ${err.message}`);
    await finishJob(jobId, "failed", "state_unreadable");
    return {
      messages: ["The saved order state is unreadable. Nothing was ordered; inspect orders/state.json."],
      waitMs: 0,
    };
  }
  if (guard) {
    await finishJob(jobId, "blocked", "guard_blocked");
    return { messages: [NOTICE_TEXT.guard_blocked], waitMs: 0 };
  }

  let menu;
  try {
    menu = await getMenu(session.internalId, ctx.session, ctx.odt);
  } catch (err) {
    log(`Menu error: ${err.message}`);
    if (isNonRetryable(err)) {
      await finishJob(jobId, "failed", "menu_failed");
      return {
        messages: ["The menu request was rejected; the job was stopped. See local logs."],
        waitMs: 0,
      };
    }
    const notice = await recordNotice(jobId, "menu_unavailable", null);
    return { messages: notice.message ? [notice.message] : [], waitMs: waitFrom(startedAt, snap.intervalSec) };
  }

  if (menu.length === 0) {
    const notice = await recordNotice(jobId, "menu_empty", null);
    return { messages: notice.message ? [notice.message] : [], waitMs: waitFrom(startedAt, snap.intervalSec) };
  }

  const checkedAt = new Date().toISOString();
  const resolved = snap.pending.map((line) => resolveLine(menu, line));
  const checks = buildChecks(resolved, checkedAt);
  const candidates = groupAvailable(resolved, checks);
  await saveChecks(jobId, checks);

  const ambiguous = resolved.filter((row) => row.result === "ambiguous");
  if (ambiguous.length) {
    const choiceMessages = await markNeedsChoice(jobId, ambiguous);
    for (const message of choiceMessages) await sendOwnerMessage(message);
  }

  if (candidates.length === 0) {
    return { waitMs: waitFrom(startedAt, snap.intervalSec) };
  }

  const total = round2(
    candidates.reduce((sum, candidate) => sum + candidate.item.price * candidate.qty, 0)
  );
  if (total > CFG.maxTotal) {
    const notice = await recordNotice(jobId, "price_cap", NOTICE_TEXT.price_cap);
    return { messages: notice.message ? [notice.message] : [], waitMs: waitFrom(startedAt, snap.intervalSec) };
  }

  const balance = await getBalance(session.regNo);
  if (balance === null || !Number.isFinite(balance)) {
    const notice = await recordNotice(jobId, "wallet_unavailable", null);
    return { messages: notice.message ? [notice.message] : [], waitMs: waitFrom(startedAt, snap.intervalSec) };
  }
  if (balance < total) {
    const notice = await recordNotice(jobId, "wallet_insufficient", NOTICE_TEXT.wallet_insufficient);
    return { messages: notice.message ? [notice.message] : [], waitMs: waitFrom(startedAt, snap.intervalSec) };
  }

  const commit = await commitOrder(jobId, candidates);
  if (!commit.ok) {
    if (commit.reason === "cancel" || commit.reason === "deadline") {
      wakeEngine();
      return { waitMs: 0 };
    }
    if (commit.reason === "price_cap") {
      const notice = await recordNotice(jobId, "price_cap", NOTICE_TEXT.price_cap);
      return { messages: notice.message ? [notice.message] : [], waitMs: waitFrom(startedAt, snap.intervalSec) };
    }
    return { waitMs: waitFrom(startedAt, snap.intervalSec) };
  }

  let orderNumber = null;
  try {
    orderNumber = await getOrderNumber(session.internalId);
    if (!(await recordOrderNumber(jobId, orderNumber))) {
      throw new FatalError("Job stopped before recording the order number.");
    }

    log(`Order ${orderNumber}: inserting ${commit.candidates.length} line(s).`);
    await insertOrder(
      buildOrderPayload(
        commit.candidates.map((candidate) => ({
          item: candidate.item,
          qty: candidate.qty,
        })),
        ctx,
        session,
        orderNumber
      )
    );

    if (!(await markPaying(jobId))) {
      throw new FatalError("Job stopped before payment.");
    }
    log(`Order ${orderNumber}: paying ${money(commit.total)}.`);
    await payOrder(session, orderNumber, commit.total);
  } catch (err) {
    log(`Order attempt failed: ${err.message}`);
    if (!orderNumber) {
      if (isNonRetryable(err)) {
        await releaseOrderItems(jobId, "order_number_failed_stopped");
        await finishJob(jobId, "failed", "order_number_failed_stopped");
        return {
          messages: [NOTICE_TEXT.order_number_failed_stopped],
          waitMs: 0,
        };
      }
      await releaseOrderItems(jobId, "order_number_failed");
      return {
        messages: [NOTICE_TEXT.order_number_failed],
        waitMs: waitFrom(startedAt, snap.intervalSec),
      };
    }

    await markNeedsAttention(jobId, orderNumber, "insert_or_payment_failed");
    return {
      messages: [
        `Order ${orderNumber} may exist but payment did not complete. The bot will NOT retry. Check History before ordering again.`,
      ],
      waitMs: 0,
    };
  }

  // The paid-order guard must be written before the job is marked paid.
  const guardSaved = writeOrderState({
    loginId: session.regNo,
    jobId,
    orderNumber,
    paidAt: new Date().toISOString(),
    date: ctx.odt,
    sessionNo: String(ctx.session),
    session: SESSION_NAMES[ctx.session],
    item: commit.candidates.map((candidate) => candidate.item.name).join(", "),
    qty: commit.candidates.reduce((sum, candidate) => sum + candidate.qty, 0),
    total: commit.total,
    items: commit.candidates.map((candidate) => ({
      name: candidate.item.name,
      qty: candidate.qty,
      price: candidate.item.price,
    })),
  });

  if (!guardSaved) {
    await markNeedsAttention(jobId, orderNumber, "guard_state_failed");
    return {
      messages: [
        `Order ${orderNumber} was paid, but the local paid-order guard could not be saved. Do NOT start another job. Check orders/ and History.`,
      ],
      waitMs: 0,
    };
  }

  const paid = await markPaid(
    jobId,
    orderNumber,
    commit.candidates,
    commit.total,
    ctx,
    session
  );

  const summary = commit.candidates
    .map((candidate) => `${candidate.item.name} x${candidate.qty}`)
    .join(", ");
  let message = `Paid order ${orderNumber}: ${summary}. Total ${money(commit.total)}.`;
  if (paid.updated && paid.remaining === 0) {
    message += " Job complete; all items were ordered.";
  } else if (paid.updated) {
    if (paid.pending !== "none") {
      message += ` Pending: ${paid.pending}. The next check is in ${snap.intervalSec}s.`;
    }
    if (paid.waiting > 0) {
      message += ` Waiting for a choice: ${paid.waitingItems}. Use /choose.`;
    }
  } else {
    message += ` Pending: ${paid.pending}. The next check is in ${snap.intervalSec}s.`;
  }

  return {
    messages: [message],
    waitMs: paid.updated && paid.remaining === 0 ? 0 : snap.intervalSec * 1000,
  };
}

async function engineLoop() {
  while (!shuttingDown) {
    let outcome;
    try {
      outcome = await engineIteration();
    } catch (err) {
      log(`Engine error: ${err.message}`);
      try {
        const job = jobCache;
        if (job?.status === "running" && job.phase !== "checking") {
          await markNeedsAttention(
            job.jobId,
            job.currentOrderNumber,
            "insert_or_payment_failed"
          );
          await sendOwnerMessage(
            "An order attempt was interrupted. The bot will NOT retry; check History."
          );
        }
      } catch (inner) {
        log(`Engine recovery error: ${inner.message}`);
      }
      outcome = { waitMs: CFG.intervalSec * 1000 };
    }

    for (const message of outcome.messages ?? []) {
      await sendOwnerMessage(message);
    }

    if (outcome.idle) {
      await waitForEngine(null);
    } else {
      await waitForEngine(outcome.waitMs);
    }
  }
}

// ---------------------------------------------------------------------------
// Startup recovery
// ---------------------------------------------------------------------------

async function recoverOnStartup() {
  const messages = await withJobLock(async () => {
    const job = jobCache;
    if (!job || job.status !== "running") return [];

    if (job.phase === "ordering" || job.phase === "paying") {
      job.status = "needs_attention";
      job.phase = "checking";
      job.needsAttentionOrderNumber = job.currentOrderNumber ?? null;
      job.lastNotice = "interrupted";
      job.lastNoticeAt = new Date().toISOString();
      saveJob(job);
      try {
        acquireLock();
        releaseLock();
      } catch {
        /* another live process owns the order lock */
      }
      return [
        job.needsAttentionOrderNumber
          ? `Order ${job.needsAttentionOrderNumber} may exist but did not finish. Check History; the bot will not retry.`
          : "An order attempt was interrupted before an order number was recorded. Check History; the bot will not retry.",
      ];
    }

    for (const item of job.items) {
      if (item.status === "in_flight") item.status = "pending";
    }

    if (!isOrderLockHeld()) {
      try {
        acquireLock();
      } catch (err) {
        log(`Could not resume the job: ${err.message}`);
        job.status = "blocked";
        job.lastNotice = "external_bot_running";
        job.lastNoticeAt = new Date().toISOString();
        saveJob(job);
        return ["Another bot process is running. The saved job is blocked; nothing was ordered."];
      }
    }

    saveJob(job);
    return [];
  });

  for (const message of messages) await sendOwnerMessage(message);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function parseCommand(text) {
  const match = String(text ?? "")
    .trim()
    .match(/^\/([A-Za-z]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return { command: match[1].toLowerCase(), args: (match[2] ?? "").trim() };
}

function commandIsStale(message, maxAgeSec) {
  const date = Number(message.date);
  if (!Number.isFinite(date)) return true;
  const ageSec = Math.floor(Date.now() / 1000) - date;
  return ageSec > maxAgeSec || ageSec < -60;
}

async function handleOrder(message, args) {
  if (commandIsStale(message, 300)) {
    await sendOwnerMessage("Ignored an old /order command. Send it again if you still want it.");
    return;
  }

  let lines;
  try {
    lines = parseOrderCommand(args);
  } catch (err) {
    await sendOwnerMessage(`Invalid /order: ${err.message}`);
    return;
  }

  const outcome = await withJobLock(async () => {
    let job = jobCache;

    if (
      job?.status === "running" &&
      Date.parse(job.deadline) <= Date.now()
    ) {
      if (job.phase !== "checking") {
        return {
          reply:
            "An order or payment is in progress. Wait for it to finish before starting a new job.",
        };
      }
      job.status = "expired";
      job.phase = "checking";
      job.cancelRequested = false;
      job.lastNotice = "deadline_reached";
      job.lastNoticeAt = new Date().toISOString();
      releaseLock();
      saveJob(job);
      job = null;
    }

    if (job?.status === "needs_attention") {
      return {
        reply:
          "The previous job needs attention. Check History, stop the daemon, remove state/job.json, and restart the daemon before starting a new order.",
      };
    }

    if (job?.status === "running") {
      if (job.cancelRequested) {
        return { reply: "The job is cancelling. Wait for it to stop, then send /order again." };
      }

      const candidateItems = job.items.map((item) => ({ ...item }));
      const added = [];
      for (const line of lines) {
        const waiting = candidateItems.find(
          (item) => item.status === "needs_choice" && item.key === line.key
        );
        if (waiting) {
          return {
            reply:
              `"${waiting.query}" is already waiting for a choice. ` +
              "Use /choose with one of its options, or /cancel if you no longer want it.",
          };
        }
        const existing = candidateItems.find(
          (item) => item.status === "pending" && item.key === line.key
        );
        if (existing) {
          const oldQty = existing.qty;
          existing.qty += line.qty;
          added.push(
            `${displayItemName(existing)} +${line.qty} (now x${existing.qty}, was x${oldQty})`
          );
        } else {
          const nextId =
            candidateItems.reduce((max, item) => Math.max(max, item.lineId), 0) + 1;
          candidateItems.push({
            lineId: nextId,
            query: line.query,
            key: line.key,
            qty: line.qty,
            status: "pending",
            lastCheck: null,
          });
          added.push(`${line.query} x${line.qty}`);
        }
      }

      try {
        validateJobCaps(activePendingItems({ items: candidateItems }));
      } catch (err) {
        return { reply: `Not added: ${err.message}` };
      }

      job.items = candidateItems;
      saveJob(job);
      wakeEngine();
      const waiting = needsChoiceItems(job);
      return {
        reply:
          `Added: ${added.join(", ")}.\n` +
          `Pending now: ${formatPending(job)}.\n` +
          (waiting.length
            ? `Waiting for a choice: ${formatItemList(waiting)}. Use /choose.\n`
            : "") +
          `The active order is not changed; new items are checked from the next round.`,
      };
    }

    try {
      validateJobCaps(lines);
    } catch (err) {
      return { reply: `Not started: ${err.message}` };
    }

    try {
      acquireLock();
    } catch (err) {
      log(`Cannot start job: ${err.message}`);
      return { reply: NOTICE_TEXT.cannot_start_lock };
    }

    try {
      job = newJob(lines);
      saveJob(job);
      wakeEngine();
      return {
        reply:
          `Started job ${job.jobId}.\n` +
          `Items: ${formatItemList(lines)}.\n` +
          `Checking every ${job.intervalSec}s. /status to monitor, /cancel to stop.`,
      };
    } catch (err) {
      try {
        releaseLock();
      } catch {
        /* ignore */
      }
      log(`Could not start job: ${err.message}`);
      return { reply: "Could not start the job because the job state could not be saved." };
    }
  });

  await sendOwnerMessage(outcome.reply);
}

function formatJobStatus(job) {
  const lines = [];
  const active = job.status === "running";
  lines.push(
    active
      ? `Job ${job.jobId}: ${job.status} (${job.phase})`
      : `Last job ${job.jobId}: ${job.status}`
  );
  lines.push(`Started: ${new Date(job.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`);
  lines.push(`Deadline: ${new Date(job.deadline).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`);

  const pending = pendingItems(job);
  const pendingLabel = active ? "Pending" : "Not ordered";
  if (pending.length) {
    lines.push("", `${pendingLabel}:`);
    for (const item of pending) {
      const check = item.lastCheck;
      const result = check
        ? `${RESULT_LABELS[check.result] ?? check.result}` +
          `${check.checkedQty ? ` (checked x${check.checkedQty})` : ""}`
        : "not checked yet";
      lines.push(`- ${displayItemName(item)} x${item.qty} — ${result}`);
    }
  } else {
    lines.push("", `${pendingLabel}: none`);
  }

  const waiting = needsChoiceItems(job);
  if (waiting.length) {
    lines.push("", active ? "Needs choice:" : "Choice not made:");
    for (const item of waiting) {
      const choices = item.choices ?? [];
      lines.push(
        `- [line ${item.lineId}] ${displayItemName(item)} x${item.qty} — ` +
          `${choices.length} option(s)`
      );
      choices.forEach((choice, index) => {
        lines.push(`  ${formatChoiceOption(choice, index)}`);
      });
      lines.push(`  Use /choose ${item.lineId} <number> for this item.`);
    }
  }

  const inFlight = job.items.filter((item) => item.status === "in_flight");
  if (inFlight.length) {
    lines.push("", job.status === "needs_attention" ? "Unresolved:" : "In flight:");
    for (const item of inFlight) {
      const orderNumber =
        job.needsAttentionOrderNumber ?? job.currentOrderNumber ?? null;
      lines.push(
        `- ${displayItemName(item)} x${item.qty} — ${
          job.status === "needs_attention"
            ? `an order ${orderNumber ? `${orderNumber} ` : ""}may exist; check History`
            : "order attempt in progress; do not stop the daemon"
        }`
      );
    }
  }

  const ordered = job.items.filter((item) => item.status === "ordered");
  if (ordered.length) {
    lines.push("", "Ordered:");
    for (const item of ordered) {
      lines.push(`- ${displayItemName(item)} x${item.qty} — order ${item.orderNumber ?? "?"}`);
    }
  }

  if (job.payments?.length) {
    lines.push("", "Payments:");
    for (const payment of job.payments) {
      lines.push(
        `- order ${payment.orderNumber}: ${money(Number(payment.total) || 0)}`
      );
    }
  }

  if (job.lastNotice) {
    lines.push(
      "",
      `Notice: ${NOTICE_TEXT[job.lastNotice] ?? String(job.lastNotice).replace(/_/g, " ")}`
    );
  }
  if (job.status === "needs_attention") {
    lines.push(
      `Order to check in History: ${job.needsAttentionOrderNumber ?? "unknown"}.`
    );
  }

  if (job.status === "running") {
    lines.push("", "The job continues independently. /cancel stops it at a safe point.");
  }
  return lines.join("\n");
}

async function idleStatus() {
  let ctx;
  try {
    ctx = resolveContext();
  } catch (err) {
    return `No active job. Status check failed: ${err.message}`;
  }

  const creds = getCredentials();
  if (!creds.loginId || !creds.pin) {
    return "No active job. LOGIN_ID/PIN are not configured in .env.";
  }

  let session;
  try {
    session = await ensureSession(creds.loginId, creds.pin);
  } catch (err) {
    log(`Idle status login failed: ${err.message}`);
    return isNonRetryable(err)
      ? "No active job. Login failed. Check LOGIN_ID/PIN in .env; see local logs."
      : "No active job. Could not reach FoodPark; see local logs.";
  }

  let guardText = "clear";
  try {
    const guard = evaluateGuard(
      readOrderState()?.lastOrder,
      ctx,
      session.regNo,
      CFG.cooldownMinutes
    );
    if (guard) guardText = "blocked (already paid in this session)";
  } catch {
    guardText = "order state unreadable";
  }

  let menuText;
  try {
    const menu = await getMenu(session.internalId, ctx.session, ctx.odt);
    menuText = `${menu.length} item(s)`;
  } catch (err) {
    if (err instanceof RetryableError) {
      menuText = `not published yet (${SESSION_NAMES[ctx.session]} may not have started)`;
    } else {
      log(`Idle status menu check failed: ${err.message}`);
      menuText = "unavailable; see local logs";
    }
  }

  return (
    `No active job.\n` +
    `Session: ${SESSION_NAMES[ctx.session]} · ${ctx.odt}\n` +
    `Menu: ${menuText}\n` +
    `Guard: ${guardText}`
  );
}

async function loadCurrentMenu() {
  const ctx = resolveContext();
  const creds = getCredentials();
  if (!creds.loginId || !creds.pin) {
    throw new FatalError("LOGIN_ID/PIN are not configured in .env.");
  }
  const session = await ensureSession(creds.loginId, creds.pin);
  const menu = await getMenu(session.internalId, ctx.session, ctx.odt);
  return { ctx, session, menu };
}

function cleanMenuName(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
}

async function handleList(args) {
  const query = String(args ?? "").trim();
  if (query.length > 100) {
    await sendOwnerMessage("List search is limited to 100 characters.");
    return;
  }

  let ctx;
  let menu;
  try {
    ({ ctx, menu } = await loadCurrentMenu());
  } catch (err) {
    log(`List failed: ${err.message}`);
    let reply;
    if (err instanceof RetryableError) {
      reply = "No menu is published for the current session yet.";
    } else if (isNonRetryable(err)) {
      reply = "Could not load the menu: login was rejected. Check LOGIN_ID/PIN in .env; see local logs.";
    } else {
      reply = "Could not load the menu from FoodPark; see local logs.";
    }
    await sendOwnerMessage(reply);
    return;
  }

  const sessionName = SESSION_NAMES[ctx.session];
  const items = query ? rankMenuMatches(menu, query) : menu;
  if (menu.length === 0) {
    await sendOwnerMessage(`No menu items are published for ${sessionName} yet.`);
    return;
  }
  if (items.length === 0) {
    await sendOwnerMessage(
      `No menu items match "${query}" in ${sessionName} · ${ctx.odt}.`
    );
    return;
  }

  const available = items.filter((item) => item.stock > 0);
  const outOfStock = items.filter((item) => item.stock <= 0);
  const lines = [];
  lines.push(
    query
      ? `"${query}" in ${sessionName} · ${ctx.odt}: ${items.length} match(es)`
      : `${sessionName} menu · ${ctx.odt}: ${available.length} available, ${outOfStock.length} out of stock`
  );

  if (available.length) {
    lines.push("", "Available:");
    available.forEach((item, index) => {
      lines.push(
        `${index + 1}. ${cleanMenuName(item.name)} — ${money(item.price)} (${formatStock(item.stock)})`
      );
    });
  } else {
    lines.push("", "No items are currently in stock.");
  }

  if (outOfStock.length) {
    lines.push("", "Out of stock:");
    for (const item of outOfStock) {
      lines.push(`- ${cleanMenuName(item.name)} — ${money(item.price)}`);
    }
  }

  lines.push(
    "",
    "Use /order item qty, item qty. Names are matched loosely; several matches will ask you to /choose."
  );
  await sendOwnerMessage(lines.join("\n"));
}

function parseChooseArgs(args) {
  const tokens = String(args ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0 || tokens.length > 2) {
    return {
      error: "Usage: /choose <number>, or /choose <lineId> <number> when several items need a choice.",
    };
  }
  const nums = tokens.map(Number);
  if (!nums.every((n) => Number.isInteger(n) && n >= 1)) {
    return { error: "Choice and line ID must be positive whole numbers." };
  }
  if (nums.length === 1) return { choice: nums[0] };
  return { lineId: nums[0], choice: nums[1] };
}

async function handleChoose(args) {
  const parsed = parseChooseArgs(args);
  if (parsed.error) {
    await sendOwnerMessage(parsed.error);
    return;
  }

  const reply = await withJobLock(async () => {
    const job = jobCache;
    if (!job || job.status !== "running") {
      return "No active job.";
    }
    if (job.cancelRequested) {
      return "The job is cancelling. Wait for it to stop.";
    }
    if (Date.parse(job.deadline) <= Date.now()) {
      if (job.phase !== "checking") {
        return "The deadline passed while an order or payment is in progress. Wait for it to finish.";
      }
      job.status = "expired";
      job.phase = "checking";
      job.cancelRequested = false;
      job.lastNotice = "deadline_reached";
      job.lastNoticeAt = new Date().toISOString();
      releaseLock();
      saveJob(job);
      return "The job deadline has passed; nothing else was ordered.";
    }

    const waiting = needsChoiceItems(job);
    if (waiting.length === 0) {
      return "No item is waiting for a choice.";
    }

    let target;
    if (parsed.lineId === undefined) {
      if (waiting.length > 1) {
        return (
          "Several items need a choice. Use /choose <lineId> <number>:\n" +
          formatWaitingLines(waiting)
        );
      }
      target = waiting[0];
    } else {
      target = waiting.find((item) => item.lineId === parsed.lineId);
      if (!target) {
        return (
          `Line ${parsed.lineId} is not waiting for a choice. Waiting:\n` +
          formatWaitingLines(waiting)
        );
      }
    }

    const choices = target.choices ?? [];
    if (parsed.choice > choices.length) {
      return `Invalid choice. Use a number from 1 to ${choices.length}.`;
    }
    const choice = choices[parsed.choice - 1];
    if (!choice || typeof choice.name !== "string" || !choice.name.trim()) {
      return "That option is no longer valid. Use /status to see the current choices.";
    }

    target.selectedName = cleanMenuName(choice.name);
    target.selectedProductId =
      typeof choice.productId === "string" ? choice.productId : null;
    target.status = "pending";
    target.choices = [];
    target.lastCheck = null;
    saveJob(job);
    wakeEngine();

    const remaining = needsChoiceItems(job);
    if (remaining.length) {
      return (
        `Selected "${target.selectedName}" for "${target.query}" x${target.qty}.\n` +
        "Still waiting for a choice:\n" +
        formatWaitingLines(remaining) +
        "\nUse /choose <lineId> <number>."
      );
    }
    return `Selected "${target.selectedName}" for "${target.query}" x${target.qty}. Checking the order now.`;
  });

  await sendOwnerMessage(reply);
}

async function handleStatus() {
  const snapshot = await withJobLock(async () => {
    return jobCache ? JSON.parse(JSON.stringify(jobCache)) : null;
  });

  if (snapshot?.status === "running") {
    await sendOwnerMessage(formatJobStatus(snapshot));
    return;
  }

  const parts = [];
  if (snapshot) parts.push(formatJobStatus(snapshot));
  parts.push(await idleStatus());
  await sendOwnerMessage(parts.join("\n\n"));
}

async function handleCancel() {
  const result = await withJobLock(async () => {
    const job = jobCache;
    if (!job || job.status !== "running") {
      return "No active job to cancel.";
    }
    if (job.phase === "ordering" || job.phase === "paying") {
      return "Cannot cancel safely: an order or payment is in progress. Wait for it to finish.";
    }
    if (job.cancelRequested) {
      return "Cancellation is already requested.";
    }
    job.cancelRequested = true;
    saveJob(job);
    wakeEngine();
    return "Cancellation requested. The job will stop before the next order.";
  });
  await sendOwnerMessage(result);
}

async function handlePing() {
  const snapshot = await withJobLock(async () => {
    return jobCache
      ? { status: jobCache.status, phase: jobCache.phase }
      : null;
  });
  const uptimeSec = Math.round((Date.now() - STARTED_AT) / 1000);
  const minutes = Math.floor(uptimeSec / 60);
  const seconds = uptimeSec % 60;
  const jobText = snapshot
    ? `${snapshot.status} (${snapshot.phase})`
    : "none";
  await sendOwnerMessage(
    `Pong. Daemon up ${minutes}m ${seconds}s. Job: ${jobText}. Order lock: ${
      isOrderLockHeld() ? "held" : "free"
    }.`
  );
}

const HELP_TEXT = `Commands:
/order item qty, item qty — start a job, or add to the running job
/list [query] — list menu items for the current session; optional search
/choose [line] <number> — choose when /order matched several items
/status — read-only snapshot; never orders
/cancel — stop at a safe point; refused during ordering/payment
/ping — daemon and job state
/help — this message

Item names may contain spaces: /order Masala Dosa 2, Filter Coffee 1
/order matches names loosely (so "Chicken Biryani" can find "Chicken Biryani
with egg"). One match orders automatically; several matches ask you to /choose.
The bot checks only pending items every INTERVAL seconds. It orders the
available subset in one payment, keeps the rest pending, and sends text only.`;

async function handleMessage(message) {
  if (!message.text) return;
  const parsed = parseCommand(message.text);
  if (!parsed) return;

  switch (parsed.command) {
    case "order":
      await handleOrder(message, parsed.args);
      break;
    case "list":
      if (commandIsStale(message, 600)) return;
      await handleList(parsed.args);
      break;
    case "choose":
      if (commandIsStale(message, 300)) {
        await sendOwnerMessage(
          "Ignored an old /choose command. Use /status to see current choices."
        );
        return;
      }
      await handleChoose(parsed.args);
      break;
    case "status":
      if (commandIsStale(message, 600)) return;
      await handleStatus();
      break;
    case "cancel":
      if (commandIsStale(message, 600)) return;
      await handleCancel();
      break;
    case "ping":
      if (commandIsStale(message, 600)) return;
      await handlePing();
      break;
    case "help":
      await sendOwnerMessage(HELP_TEXT);
      break;
    default:
      await sendOwnerMessage("Unknown command. /help lists the fixed commands.");
  }
}

// ---------------------------------------------------------------------------
// Telegram polling
// ---------------------------------------------------------------------------

let shuttingDown = false;
let unauthorizedCount = 0;
let unauthorizedLoggedAt = 0;

function log(message) {
  console.log(`[${clock()}] ${String(message).slice(0, 800)}`);
}

async function pollLoop() {
  let { lastUpdateId } = readTelegramState();

  while (!shuttingDown) {
    await flushOutbox();

    let updates;
    try {
      updates = await telegramCall(
        "getUpdates",
        {
          offset: lastUpdateId === null ? undefined : lastUpdateId + 1,
          timeout: CFG.pollTimeoutSec,
          allowed_updates: ["message"],
        },
        (CFG.pollTimeoutSec + 10) * 1000
      );
    } catch (err) {
      log(`Polling error: ${err.message}`);
      if (err.code === 409) {
        log("Another process is polling this Telegram bot token. Stopping.");
        return false;
      }
      if (err.code === 401 || err.code === 404) {
        log(
          `Telegram rejected TELEGRAM_BOT_TOKEN (HTTP ${err.code}). ` +
            "Get a valid token from @BotFather, update .env, and restart."
        );
        return false;
      }
      if (err.code >= 400 && err.code < 500 && err.code !== 429) {
        log("Telegram rejected the request. Stopping.");
        return false;
      }
      const waitMs = err.retryAfter ? err.retryAfter * 1000 : 3000;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    if (!Array.isArray(updates)) continue;

    for (const update of updates) {
      if (!Number.isInteger(update?.update_id)) continue;
      if (lastUpdateId !== null && update.update_id <= lastUpdateId) continue;

      // Persist the cursor before acting so a crash cannot replay an /order.
      lastUpdateId = update.update_id;
      try {
        writeTelegramState(lastUpdateId);
      } catch (err) {
        log(`Could not persist the Telegram cursor: ${err.message}. Stopping.`);
        return false;
      }

      const message = update.message;
      if (!message) continue;
      if (!isAuthorized(message)) {
        unauthorizedCount += 1;
        const now = Date.now();
        if (now - unauthorizedLoggedAt > 60_000) {
          log(`Ignored ${unauthorizedCount} unauthorized Telegram update(s).`);
          unauthorizedCount = 0;
          unauthorizedLoggedAt = now;
        }
        continue;
      }

      try {
        await handleMessage(message);
      } catch (err) {
        log(`Command failed: ${err.message}`);
        await sendOwnerMessage("The command failed. See the local daemon log.");
      }
    }
  }
  return true;
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Received ${signal}; stopping.`);
  wakeEngine();
  releaseLock();
  releaseDaemonLock();
  process.exit(signal === "SIGINT" ? 130 : 143);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  acquireDaemonLock();
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  loadJob();
  await recoverOnStartup();

  const engine = engineLoop().catch((err) => {
    log(`Fatal engine error: ${err.message}`);
    shutdown("ENGINE");
  });

  log("FoodPark Telegram daemon started.");
  const polled = await pollLoop();
  if (!polled) {
    process.exitCode = 1;
  }

  shuttingDown = true;
  wakeEngine();
  await engine;
  releaseLock();
  releaseDaemonLock();
}

export { CFG, normalizeItemName };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`\nERROR: ${err.message}`);
    releaseLock();
    releaseDaemonLock();
    process.exitCode = 1;
  });
}
