/**
 * Shared FoodParkCC API, session, order and guard helpers.
 *
 * Used by both the manual CLI (bot.js) and the Telegram daemon
 * (foodpark-telegram.js). No npm dependencies.
 */

import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve as resolvePath, sep } from "node:path";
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

export const MIN_NODE_VERSION = "26.15.1";

function nodeVersionAtLeast(actual, minimum) {
  const a = String(actual).split(".").map(Number);
  const b = String(minimum).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) > (b[i] ?? 0)) return true;
    if ((a[i] ?? 0) < (b[i] ?? 0)) return false;
  }
  return true;
}

if (!nodeVersionAtLeast(process.versions.node, MIN_NODE_VERSION)) {
  console.error(
    `Node.js ${MIN_NODE_VERSION}+ is required (you have ${process.versions.node}).`
  );
  process.exit(1);
}

export const ENV_PATH = fileURLToPath(new URL(".env", import.meta.url));

function dirUrlFromEnv(envKey, fallbackUrl) {
  const override = process.env[envKey];
  if (!override) return fallbackUrl;
  const abs = resolvePath(override);
  return pathToFileURL(abs.endsWith(sep) ? abs : `${abs}${sep}`);
}

// FOODPARK_ORDERS_DIR and FOODPARK_STATE_DIR are optional environment-only
// overrides used by tests.
export const ORDERS_DIR = dirUrlFromEnv(
  "FOODPARK_ORDERS_DIR",
  new URL("./orders/", import.meta.url)
);
export const STATE_DIR = process.env.FOODPARK_STATE_DIR
  ? resolvePath(process.env.FOODPARK_STATE_DIR)
  : fileURLToPath(new URL("./state/", import.meta.url));
export const STATE_PATH = new URL("state.json", ORDERS_DIR);
export const LOCK_PATH = new URL(".lock", ORDERS_DIR);

export function readDotEnv() {
  const result = {};
  try {
    const text = readFileSync(ENV_PATH, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      const eq = line.indexOf("=");
      if (eq < 1) continue;

      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      result[key] = value;
    }
  } catch {
    /* no .env */
  }
  return result;
}

// Real environment variables win, then .env. Re-read every time so credentials
// can be filled in while the bot is already waiting.
export function envValue(key) {
  const fromProcess = process.env[key];
  if (fromProcess !== undefined && fromProcess !== "") return fromProcess;
  return readDotEnv()[key];
}

export const API_BASE =
  envValue("FOODPARK_API") || "https://foodparkcc.fpcc.workers.dev";
export const SITE_URL = "https://foodparkcc.pages.dev";
export const SESSION_NAMES = { 1: "Breakfast", 2: "Lunch", 3: "Snacks", 4: "Dinner" };
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export class FatalError extends Error {}
export class RetryableError extends Error {}

export function clock() {
  return new Date().toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour12: false,
  });
}

export function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function money(n) {
  return `\u20b9${n.toFixed(2)}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Persistent paid-order guard and single-instance lock
// ---------------------------------------------------------------------------

const STATE_VERSION = 2;

export function formatPaidAt(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value ?? "unknown");
  return date.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function validateStateObject(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is not an object`);
  }
  return value;
}

export function readOrderState() {
  try {
    const text = readFileSync(STATE_PATH, "utf8");
    if (!text.trim()) return null;
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("state file is not an object");
    }
    return {
      version: Number(parsed.version) || 1,
      lastOrder: validateStateObject(parsed.lastOrder, "lastOrder"),
      unresolvedOrder: validateStateObject(parsed.unresolvedOrder, "unresolvedOrder"),
    };
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new FatalError(
      `Could not read ${fileURLToPath(STATE_PATH)}: ${err.message}. ` +
        `Inspect or delete that file before ordering again.`
    );
  }
}

export function writeOrderState(lastOrder, unresolvedOrder = null) {
  try {
    mkdirSync(ORDERS_DIR, { recursive: true, mode: 0o700 });
    const tmp = new URL(`state.json.tmp-${process.pid}`, ORDERS_DIR);
    writeFileSync(
      tmp,
      `${JSON.stringify(
        {
          version: STATE_VERSION,
          lastOrder: lastOrder ?? null,
          unresolvedOrder: unresolvedOrder ?? null,
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
    renameSync(tmp, STATE_PATH);
    return true;
  } catch (err) {
    console.warn(`\nWARNING: could not save the order guard state: ${err.message}`);
    console.warn("Do not start another order until History has been checked.");
    return false;
  }
}

export function writeUnresolvedOrder(unresolvedOrder) {
  const current = readOrderState();
  return writeOrderState(current?.lastOrder ?? null, unresolvedOrder);
}

export function clearUnresolvedOrder() {
  const current = readOrderState();
  if (!current?.unresolvedOrder) return true;
  return writeOrderState(current.lastOrder ?? null, null);
}

export function guardDetails(last) {
  return (
    `order ${last.orderNumber ?? "?"} ` +
    `(${last.item ?? "?"} x${last.qty ?? "?"}, ${money(Number(last.total) || 0)}) ` +
    `paid ${formatPaidAt(last.paidAt)}`
  );
}

export function unresolvedDetails(unresolved) {
  return (
    `order ${unresolved.orderNumber ?? "unknown"} ` +
    `(${unresolved.item ?? "?"} x${unresolved.qty ?? "?"}, ` +
    `${money(Number(unresolved.total) || 0)}) ` +
    `started ${formatPaidAt(unresolved.startedAt)}`
  );
}

// A paid order only blocks another payment when the optional cooldown is
// configured. Multiple orders in one session are expected. The unresolved
// guard is separate and cannot be bypassed with --force.
export function evaluateGuard(lastOrder, ctx, loginId, cooldownMinutes, allowedJobId) {
  if (!lastOrder) return null;
  if (lastOrder.loginId && loginId && lastOrder.loginId !== loginId) return null;
  if (allowedJobId && lastOrder.jobId && lastOrder.jobId === allowedJobId) return null;

  const sameSession =
    lastOrder.date === ctx.odt && String(lastOrder.sessionNo) === String(ctx.session);
  const paidAt = Date.parse(lastOrder.paidAt);
  const ageMinutes = Number.isFinite(paidAt) ? (Date.now() - paidAt) / 60000 : Infinity;
  const withinCooldown =
    cooldownMinutes > 0 && Number.isFinite(paidAt) && ageMinutes < cooldownMinutes;

  if (!withinCooldown) return null;

  return {
    lastOrder,
    sameSession,
    withinCooldown,
    ageMinutes,
    reason:
      `the last paid order was ${Math.max(0, Math.round(ageMinutes))} min ago ` +
      `(cooldown ${cooldownMinutes} min)`,
  };
}

export function checkOrderGuard(lastOrder, ctx, loginId, cooldownMinutes) {
  const guard = evaluateGuard(lastOrder, ctx, loginId, cooldownMinutes);
  if (!guard) return;
  throw new FatalError(
    `Refusing to order: ${guard.reason}. Details: ${guardDetails(guard.lastOrder)}. ` +
      `Pass --force to override.`
  );
}

export function checkUnresolvedOrder(state) {
  if (!state?.unresolvedOrder) return;
  throw new FatalError(
    `Refusing to order: ${unresolvedDetails(state.unresolvedOrder)} is unresolved. ` +
      `Check ${SITE_URL}/history, then run: node bot.js --clear-unresolved. ` +
      `--force does not bypass this guard.`
  );
}

export function checkOrderBlockers(
  state,
  ctx,
  loginId,
  cooldownMinutes,
  { allowedJobId, force = false } = {}
) {
  checkUnresolvedOrder(state);
  if (!force) {
    checkOrderGuard(state?.lastOrder, ctx, loginId, cooldownMinutes);
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function readLockOwner() {
  try {
    return JSON.parse(readFileSync(LOCK_PATH, "utf8"));
  } catch {
    return null;
  }
}

let lockHeld = false;
let lockListenersAttached = false;

export function releaseLock() {
  if (!lockHeld) return;
  lockHeld = false;
  try {
    const owner = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
    if (owner?.pid !== process.pid) return;
    unlinkSync(LOCK_PATH);
  } catch {
    /* already gone or unreadable */
  }
}

export function acquireLock() {
  mkdirSync(ORDERS_DIR, { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(LOCK_PATH, "wx");
    } catch (err) {
      if (err.code !== "EEXIST") {
        throw new FatalError(
          `Could not create ${fileURLToPath(LOCK_PATH)}: ${err.message}`
        );
      }

      const owner = readLockOwner();
      if (owner && isProcessAlive(owner.pid)) {
        throw new FatalError(
          `Another bot instance is already running (PID ${owner.pid}). ` +
            `Stop it first, or delete ${fileURLToPath(LOCK_PATH)} if it is stale.`
        );
      }

      if (!owner) {
        let ageMs = Infinity;
        try {
          ageMs = Date.now() - statSync(LOCK_PATH).mtimeMs;
        } catch {
          /* vanished */
        }
        if (ageMs < 10_000) {
          throw new FatalError(
            `The lock file ${fileURLToPath(LOCK_PATH)} is being created. ` +
              `Try again in a few seconds.`
          );
        }
      }

      try {
        unlinkSync(LOCK_PATH);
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
        unlinkSync(LOCK_PATH);
      } catch {
        /* ignore */
      }
      throw new FatalError(
        `Could not write ${fileURLToPath(LOCK_PATH)}: ${err.message}`
      );
    }

    closeSync(fd);
    lockHeld = true;

    if (!lockListenersAttached) {
      lockListenersAttached = true;
      process.on("exit", releaseLock);
      for (const [signal, code] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ]) {
        process.on(signal, () => {
          releaseLock();
          process.exit(code);
        });
      }
    }
    return;
  }

  throw new FatalError(`Could not acquire ${fileURLToPath(LOCK_PATH)}.`);
}

export function isOrderLockHeld() {
  return lockHeld;
}

// ---------------------------------------------------------------------------
// API and session
// ---------------------------------------------------------------------------

export async function api(path, body) {
  const res = await fetch(API_BASE + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/javascript, */*; q=0.01",
      "User-Agent": "FoodParkBot/1.0 (personal use)",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });

  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`${path} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  if (text.trim().startsWith("<")) {
    throw new Error(`${path} returned HTML (blocked by Cloudflare?)`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function istParts() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());

  const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
  const monthIndex = Number(get("month"));

  return {
    day: get("day"),
    month: MONTHS[monthIndex - 1] ?? "Jan",
    year: get("year"),
    weekday: get("weekday").toUpperCase(),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    second: Number(get("second")),
  };
}

export function resolveContext(overrideSession) {
  const p = istParts();
  const auto = p.hour < 11 ? "1" : p.hour < 15 ? "2" : p.hour < 18 ? "3" : "4";
  const session = overrideSession ?? auto;
  if (!SESSION_NAMES[session]) {
    throw new FatalError(`Invalid session "${session}" (use 1-4).`);
  }

  return {
    ...p,
    session,
    auto,
    odt: `${p.day}-${p.month}-${p.year}`,
  };
}

export function getCredentials() {
  let loginId = String(envValue("LOGIN_ID") ?? "").trim();
  let pin = String(envValue("PIN") ?? "").trim();

  if (loginId === "your_login_id") loginId = "";
  if (pin === "your_pin") pin = "";

  return { loginId, pin };
}

let cachedAuth = null;

export async function ensureSession(loginId, pin) {
  if (cachedAuth && cachedAuth.regNo === loginId && cachedAuth.pin === pin) {
    return cachedAuth;
  }

  const data = await api("/api/GetOTPChecking", { MobileNo: loginId, OtpNo: pin });

  if (!Array.isArray(data) || data.length === 0) {
    throw new FatalError(`Login failed: ${JSON.stringify(data).slice(0, 200)}`);
  }

  const row = data[0];
  const status = String(row.OtpSts ?? "");
  if (!status.includes("Success") && !status.includes("duplicate")) {
    throw new FatalError(`Login rejected: ${status || "no status returned"}`);
  }

  const parts = status.split("|");
  if (parts.length <= 6) {
    throw new FatalError(`Unexpected login response: ${status.slice(0, 120)}`);
  }

  cachedAuth = {
    regNo: loginId,
    internalId: parts[6],
    logId: row.logid || "1",
    name: parts[5] || "Student",
    pin,
  };

  console.log(`  Logged in as ${cachedAuth.name} (${cachedAuth.regNo}).`);
  return cachedAuth;
}

export function resetAuthCache() {
  cachedAuth = null;
}

export async function getMenu(internalId, sessionNo, odt) {
  const raw = await api("/api/GetOptionMenuItems", {
    DocumentNo: "6",
    SessionNo: sessionNo,
    mobno: internalId,
    flg: "2",
    oid: "2",
    odt,
  });

  if (!Array.isArray(raw)) {
    throw new RetryableError(
      `Menu unavailable for ${SESSION_NAMES[sessionNo]} (server said: ${JSON.stringify(raw).slice(0, 120)}).`
    );
  }

  return raw.map((x) => {
    const stock = Number(x.StockQty !== undefined ? x.StockQty : 999);
    const price = Number(x.retrt || x.rt || 0);
    return {
      pid: String(x.meitid || x.pid || ""),
      name: String(x.meitdes || x.ides || x.dispname || "").trim(),
      sub: x.dispname || "",
      stall: x.skudes || "",
      price: Number.isFinite(price) ? price : 0,
      stock: Number.isFinite(stock) ? stock : 999,
      sku: x.skuid === undefined || x.skuid === null ? "" : String(x.skuid),
      tb: x.tb,
      sname: x.odtdes,
      type: x.type || "P",
    };
  });
}

export function searchMenu(items, query) {
  const q = query.trim().toLowerCase();
  const exact = items.filter((i) => i.name.toLowerCase() === q);
  if (exact.length) return exact;

  return items.filter((i) =>
    [i.name, i.sub, i.stall].some((field) => String(field).toLowerCase().includes(q))
  );
}

// Parse a CLI fallback expression such as "Item A | Item B" with an optional
// comma-separated quantity per alternative. A single quantity applies to all.
export function parseFallbackOrder(productText, rawQty) {
  const queries = String(productText ?? "")
    .split("|")
    .map((part) => part.trim());
  if (queries.length === 0 || queries.some((part) => !part)) {
    throw new FatalError('Each "|" alternative needs an item name.');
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
        `Got ${quantities.length} quantities for ${queries.length} alternatives. ` +
          "Pass one quantity per alternative, or one quantity for all."
      );
    }
  }

  return queries.map((query, index) => ({ query, qty: quantities[index] }));
}

// Pick the first ready alternative from a single menu snapshot. Alternatives
// are never combined; the caller orders only the returned item and quantity.
export function chooseFallbackItem(menu, alternatives, { first = false } = {}) {
  const outcomes = [];

  for (const alternative of alternatives) {
    const matches = searchMenu(menu, alternative.query);
    if (matches.length === 0) {
      outcomes.push({ ...alternative, result: "not_found", item: null });
      continue;
    }
    if (matches.length > 1 && !first) {
      return {
        selected: null,
        ambiguous: { ...alternative, matches },
        outcomes,
      };
    }

    const item = matches[0];
    if (!item.pid || !item.sku || !item.tb) {
      outcomes.push({ ...alternative, result: "invalid_item", item });
      continue;
    }
    if (!Number.isFinite(item.price) || item.price <= 0) {
      outcomes.push({ ...alternative, result: "invalid_price", item });
      continue;
    }
    if (item.stock <= 0) {
      outcomes.push({ ...alternative, result: "out_of_stock", item });
      continue;
    }
    if (item.stock < alternative.qty) {
      outcomes.push({ ...alternative, result: "stock_short", item });
      continue;
    }

    const outcome = { ...alternative, result: "available", item };
    outcomes.push(outcome);
    return {
      selected: { query: alternative.query, qty: alternative.qty, item },
      ambiguous: null,
      outcomes,
    };
  }

  return { selected: null, ambiguous: null, outcomes };
}

function normalizeMenuText(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function tokenSimilarity(a, b) {
  if (a === b) return 1;
  if (Math.min(a.length, b.length) < 3) return 0;
  if (a.startsWith(b) || b.startsWith(a)) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    return ratio >= 0.6 ? 0.9 : 0;
  }
  const maxLength = Math.max(a.length, b.length);
  const similarity = 1 - editDistance(a, b) / maxLength;
  return similarity >= 0.8 ? similarity : 0;
}

function tokenCoverage(queryTokens, targetTokens) {
  if (queryTokens.length === 0) return 0;
  let matched = 0;
  for (const queryToken of queryTokens) {
    let best = 0;
    for (const targetToken of targetTokens) {
      const similarity = tokenSimilarity(queryToken, targetToken);
      if (similarity > best) best = similarity;
    }
    matched += best;
  }
  return matched / queryTokens.length;
}

// Rank menu items by semantic similarity to the query. Exact names win;
// otherwise all reasonable candidates are returned so the caller can either
// order a unique match or ask the user to choose among several.
export function rankMenuMatches(items, query) {
  const normalized = normalizeMenuText(query);
  if (!normalized) return [];
  const queryTokens = normalized.split(" ");

  const scored = [];
  for (const item of items) {
    const name = normalizeMenuText(item.name);
    if (!name) continue;
    const nameTokens = name.split(" ");
    const subTokens = normalizeMenuText(item.sub).split(" ").filter(Boolean);
    const stallTokens = normalizeMenuText(item.stall).split(" ").filter(Boolean);
    const nameCoverage = tokenCoverage(queryTokens, nameTokens);
    const extraCoverage = tokenCoverage(queryTokens, [
      ...nameTokens,
      ...subTokens,
      ...stallTokens,
    ]);

    let score = 0;
    if (name === normalized) score = 1000;
    else if (name.startsWith(`${normalized} `)) score = 900 + nameCoverage * 50;
    else if (name.includes(normalized)) score = 800 + nameCoverage * 50;
    else if (nameCoverage >= 0.75) score = 600 + nameCoverage * 100;
    else if (extraCoverage >= 0.9) score = 400 + extraCoverage * 100;
    else continue;

    scored.push({ item, score });
  }

  scored.sort(
    (a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name)
  );
  const exact = scored.filter((entry) => entry.score === 1000);
  return (exact.length ? exact : scored).map((entry) => entry.item);
}

export function printMenu(items) {
  items.forEach((item, index) => {
    const bits = [`${String(index + 1).padStart(3)}. ${item.name}`];
    if (item.sub && item.sub !== item.name) bits.push(`- ${item.sub}`);
    bits.push(money(item.price));
    if (item.stall) bits.push(`[${item.stall}]`);
    if (item.stock < 999) bits.push(`(${item.stock} left)`);
    console.log(bits.join("  "));
  });
}

// Read-only --list view: available items only, lowest stock first. Each line
// contains the numbered item name and remaining quantity.
export function printAvailableMenu(items) {
  const available = items
    .filter((item) => item.stock > 0)
    .sort((a, b) => a.stock - b.stock);

  available.forEach((item, index) => {
    console.log(`${String(index + 1).padStart(3)}. ${item.name} (${item.stock} left)`);
  });
  return available.length;
}

export async function getBalance(regNo) {
  try {
    const data = await api(`/api/getstudWBalinfo?rno=${encodeURIComponent(regNo)}`);
    if (Array.isArray(data) && data[0] && data[0].bal !== undefined) {
      const raw = data[0].bal;
      if (raw === null || raw === "") return null;
      const balance = Number(raw);
      return Number.isFinite(balance) ? balance : null;
    }
  } catch {
    /* balance is optional for read-only status, but ordering fails closed */
  }
  return null;
}

// ---------------------------------------------------------------------------
// Ordering and payment
// ---------------------------------------------------------------------------

export async function getOrderNumber(internalId) {
  const rows = await api("/api/GetOrderIdDetails", {
    MobileNo: internalId,
    TableNo: "1",
  });
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new RetryableError(
      `Could not get an order number: ${JSON.stringify(rows).slice(0, 200)}`
    );
  }

  const orderNo = rows[0].OrderNo || rows[0].OrderNumber;
  if (!orderNo) throw new RetryableError("Order number missing from server response.");
  return String(orderNo);
}

// lines: [{ item, qty }] - exactly these products and quantities, nothing else.
export function buildOrderPayload(lines, ctx, session, orderNumber) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new FatalError("No items to order.");
  }

  let total = 0;
  const items = lines.map(({ item, qty }) => {
    if (!Number.isInteger(qty) || qty < 1) {
      throw new FatalError(`Invalid quantity for "${item?.name ?? "?"}".`);
    }
    const price = Number(item?.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new FatalError(`Invalid price for "${item?.name ?? "?"}".`);
    }
    const amount = round2(price * qty);
    total = round2(total + amount);
    return {
      productId: `${item.sku}_${item.pid}_${item.tb}`,
      quantity: qty,
      ides: item.name,
      rt: item.price,
      amt: amount,
      tp: item.type || "P",
      odt: ctx.odt,
      odtdes: ctx.weekday,
      tb: item.tb,
      pid: item.pid,
      dtstr: ctx.odt,
      ldes: item.sub || "",
      cal: "",
      sname: item.sname,
      skid: item.sku,
      flag: 1,
      optcls: "",
    };
  });

  return {
    items,
    OrderNumber: orderNumber,
    TableNo: "1",
    ItemTotal: total.toFixed(2),
    OutLetId: "2",
    MobileNo: session.internalId,
    RefNo: "",
  };
}

export async function insertOrder(payload) {
  // The website waits 250 ms after reserving the order number before the
  // first insert attempt, so match that timing.
  await sleep(250);

  let last;
  for (let attempt = 1; attempt <= 4; attempt++) {
    last = await api("/api/GetOutletListInsert", payload);
    if (last !== 0 && last !== "0") return last;

    if (attempt < 4) {
      const wait = attempt === 1 ? 1000 : 2000;
      console.warn(`  insert returned 0 (attempt ${attempt}/4), retrying in ${wait}ms...`);
      await sleep(wait);
    }
  }

  throw new FatalError(
    `Order insert failed after 4 attempts (last: ${JSON.stringify(last)}).`
  );
}

export async function payOrder(session, orderNumber, amount) {
  const result = await api("/api/OnlineWPayment", {
    MobileNo: session.internalId,
    OrderNumber: orderNumber,
    OrderAmount: amount.toFixed(2),
    ouid: "2",
    Otp: session.pin,
    p1: session.regNo,
  });

  if (typeof result !== "string" || !result.startsWith("1|")) {
    throw new FatalError(`Payment not accepted: ${JSON.stringify(result).slice(0, 300)}`);
  }
  return result;
}

export function isNonRetryable(err) {
  if (err instanceof FatalError) return true;
  const status = err?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429 && status !== 408;
}
