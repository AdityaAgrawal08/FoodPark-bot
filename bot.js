#!/usr/bin/env node
/**
 * FoodParkCC order bot
 * Talks to the same JSON API as https://foodparkcc.pages.dev
 *
 * Node.js 20.12+ (native fetch, util.parseArgs). No npm dependencies.
 *
 * By default the bot keeps checking until the item is available, then
 * places exactly one order, pays, prints the order QR and stops.
 * Use --once for a single check.
 */

import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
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
import { spawn } from "node:child_process";
import { inflateSync } from "node:zlib";

const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 20 || (nodeMajor === 20 && nodeMinor < 12)) {
  console.error(`Node.js 20.12+ is required (you have ${process.versions.node}).`);
  process.exit(1);
}

const ENV_PATH = fileURLToPath(new URL(".env", import.meta.url));
const ORDERS_DIR = new URL("./orders/", import.meta.url);
const STATE_PATH = new URL("state.json", ORDERS_DIR);
const LOCK_PATH = new URL(".lock", ORDERS_DIR);

function readDotEnv() {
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
function envValue(key) {
  const fromProcess = process.env[key];
  if (fromProcess !== undefined && fromProcess !== "") return fromProcess;
  return readDotEnv()[key];
}

const API_BASE = envValue("FOODPARK_API") || "https://foodparkcc.fpcc.workers.dev";
const SITE_URL = "https://foodparkcc.pages.dev";
const SESSION_NAMES = { 1: "Breakfast", 2: "Lunch", 3: "Snacks", 4: "Dinner" };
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

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    product: { type: "string", short: "p" },
    qty: { type: "string", short: "q" },
    session: { type: "string", short: "s" },
    interval: { type: "string", short: "i" },
    list: { type: "boolean", default: false },
    first: { type: "boolean", default: false },
    once: { type: "boolean", default: false },
    status: { type: "boolean", default: false },
    force: { type: "boolean", short: "f", default: false },
    cooldown: { type: "string" },
    notify: { type: "boolean", short: "n", default: false },
    "dry-run": { type: "boolean", short: "d", default: false },
    yes: { type: "boolean", short: "y", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const HELP = `
FoodParkCC order bot

By default it retries forever until the item is available, then places
exactly one order, pays, prints the order QR and stops. Press Ctrl+C to
stop it while it is waiting.

A paid order is recorded in orders/state.json. Running again in the same
session is refused unless you pass --force. Only one bot instance can run
at a time (orders/.lock).

Usage:
  node bot.js "Masala Dosa"              # wait for it, then ask before paying
  node bot.js "Masala Dosa" --yes        # wait for it, then pay automatically
  node bot.js "Dosa" --qty 2 --yes
  node bot.js "Dosa" --once              # single check, then exit
  node bot.js "Dosa" --dry-run           # wait, but do not order
  node bot.js --status "Dosa"            # login/wallet/menu check, no order
  node bot.js --list                     # show today's menu (one shot)

Options:
  -p, --product <name>   Item to search for (or pass as argument)
  -q, --qty <n>          Quantity (default 1)
  -s, --session <1-4>    Force session: 1 Breakfast, 2 Lunch, 3 Snacks, 4 Dinner
  -i, --interval <sec>   Seconds between checks (default 10)
      --status           Show login, wallet, last order and item status; exit
  -f, --force            Ignore the saved-order guard (same session / cooldown)
      --cooldown <min>   Extra guard: block if the last order was < N min ago
      --once             Check once and exit on failure
      --list             List menu items and exit
      --first            Take the first match instead of failing on ambiguity
  -d, --dry-run          Do everything except placing/paying
  -n, --notify           Desktop notification via notify-send
  -y, --yes              Skip the confirmation prompt
  -h, --help             Show this help

Environment (.env):
  LOGIN_ID               Your FoodParkCC / Proodle login ID
  PIN                    Your PIN (also used by the payment step)
  PRODUCT, QTY           Optional defaults
  SESSION                Optional session override (1-4)
  INTERVAL               Optional retry interval in seconds
  COOLDOWN_MINUTES       Optional extra cooldown (default 0, same-session guard still applies)
  AUTO_CONFIRM=true      Same as --yes
  NOTIFY=true            Same as --notify
  WEBHOOK_URL            Optional URL; receives JSON notifications
`;

class FatalError extends Error {}
class RetryableError extends Error {}

function clock() {
  return new Date().toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour12: false,
  });
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function money(n) {
  return `\u20b9${n.toFixed(2)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Persistent paid-order guard and single-instance lock
// ---------------------------------------------------------------------------

const STATE_VERSION = 1;

function formatPaidAt(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value ?? "unknown");
  return date.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function readOrderState() {
  try {
    const text = readFileSync(STATE_PATH, "utf8");
    if (!text.trim()) return null;
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") {
      throw new Error("state file is not an object");
    }
    return parsed;
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new FatalError(
      `Could not read ${fileURLToPath(STATE_PATH)}: ${err.message}. ` +
        `Inspect or delete that file, or pass --force.`
    );
  }
}

function writeOrderState(lastOrder) {
  try {
    mkdirSync(ORDERS_DIR, { recursive: true });
    const tmp = new URL(`state.json.tmp-${process.pid}`, ORDERS_DIR);
    writeFileSync(
      tmp,
      `${JSON.stringify({ version: STATE_VERSION, lastOrder }, null, 2)}\n`
    );
    renameSync(tmp, STATE_PATH);
  } catch (err) {
    console.warn(`\nWARNING: could not save the paid-order guard state: ${err.message}`);
    console.warn("The bot will still stop; do not re-run it without checking History.");
  }
}

function guardDetails(last) {
  return (
    `order ${last.orderNumber ?? "?"} ` +
    `(${last.item ?? "?"} x${last.qty ?? "?"}, ${money(Number(last.total) || 0)}) ` +
    `paid ${formatPaidAt(last.paidAt)}`
  );
}

function evaluateGuard(lastOrder, ctx, loginId, cooldownMinutes) {
  if (!lastOrder) return null;
  if (lastOrder.loginId && loginId && lastOrder.loginId !== loginId) return null;

  const sameSession =
    lastOrder.date === ctx.odt && String(lastOrder.sessionNo) === String(ctx.session);
  const paidAt = Date.parse(lastOrder.paidAt);
  const ageMinutes = Number.isFinite(paidAt) ? (Date.now() - paidAt) / 60000 : Infinity;
  const withinCooldown =
    cooldownMinutes > 0 && Number.isFinite(paidAt) && ageMinutes < cooldownMinutes;

  if (!sameSession && !withinCooldown) return null;

  return {
    lastOrder,
    sameSession,
    withinCooldown,
    ageMinutes,
    reason: sameSession
      ? `this ${SESSION_NAMES[ctx.session]} session already has a paid order`
      : `the last paid order was ${Math.max(0, Math.round(ageMinutes))} min ago ` +
        `(cooldown ${cooldownMinutes} min)`,
  };
}

function checkOrderGuard(lastOrder, ctx, loginId, cooldownMinutes) {
  const guard = evaluateGuard(lastOrder, ctx, loginId, cooldownMinutes);
  if (!guard) return;
  throw new FatalError(
    `Refusing to order: ${guard.reason}. Details: ${guardDetails(guard.lastOrder)}. ` +
      `Pass --force to override.`
  );
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function readLockOwner() {
  try {
    return JSON.parse(readFileSync(LOCK_PATH, "utf8"));
  } catch {
    return null;
  }
}

let lockHeld = false;

function releaseLock() {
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

function acquireLock() {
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
    return;
  }

  throw new FatalError(`Could not acquire ${fileURLToPath(LOCK_PATH)}.`);
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

function desktopNotify(title, message) {
  try {
    const child = spawn("notify-send", ["-a", "FoodPark Bot", title, message], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* notify-send is optional */
  }
}

function webhookNotify(event, title, message) {
  const url = envValue("WEBHOOK_URL");
  if (!url) return;

  const payload = {
    event,
    title,
    message,
    timestamp: new Date().toISOString(),
  };

  try {
    void fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  } catch {
    /* invalid webhook URL; notifications are optional */
  }
}

function notify(event, title, message, opts = {}) {
  if (["item-found", "order-paid", "order-failed"].includes(event)) {
    process.stdout.write("\u0007");
  }
  if (opts.desktop) desktopNotify(title, message);
  webhookNotify(event, title, message);
}

async function api(path, body) {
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

function istParts() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    weekday: "long",
    hour: "2-digit",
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
  };
}

function resolveContext(overrideSession) {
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

function getCredentials() {
  let loginId = String(envValue("LOGIN_ID") ?? "").trim();
  let pin = String(envValue("PIN") ?? "").trim();

  if (loginId === "your_login_id") loginId = "";
  if (pin === "your_pin") pin = "";

  return { loginId, pin };
}

let cachedAuth = null;
let paidOrder = null;

async function ensureSession(loginId, pin) {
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

async function getMenu(internalId, sessionNo, odt) {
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

function searchMenu(items, query) {
  const q = query.trim().toLowerCase();
  const exact = items.filter((i) => i.name.toLowerCase() === q);
  if (exact.length) return exact;

  return items.filter((i) =>
    [i.name, i.sub, i.stall].some((field) => String(field).toLowerCase().includes(q))
  );
}

function printMenu(items) {
  items.forEach((item, index) => {
    const bits = [`${String(index + 1).padStart(3)}. ${item.name}`];
    if (item.sub && item.sub !== item.name) bits.push(`- ${item.sub}`);
    bits.push(money(item.price));
    if (item.stall) bits.push(`[${item.stall}]`);
    if (item.stock < 999) bits.push(`(${item.stock} left)`);
    console.log(bits.join("  "));
  });
}

async function getBalance(regNo) {
  try {
    const data = await api(`/api/getstudWBalinfo?rno=${encodeURIComponent(regNo)}`);
    if (Array.isArray(data) && data[0] && data[0].bal !== undefined) {
      return Number(data[0].bal);
    }
  } catch {
    /* balance is optional */
  }
  return null;
}

// ---------------------------------------------------------------------------
// Order QR
//
// The Orders screen loads the QR from GET /api/orderQR?ordno=<order>, which
// returns a base64 PNG. We save the PNG and also draw it in the terminal with
// half-block characters, so it can be scanned without opening the site.
// No image libraries are used: PNG is decoded with Node's built-in zlib.
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = 0x89504e47;

function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== PNG_SIGNATURE) {
    throw new Error("not a PNG image");
  }

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  const idat = [];

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = [];
      for (let i = 0; i + 2 < data.length; i += 3) {
        palette.push([data[i], data[i + 1], data[i + 2]]);
      }
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (!width || !height) throw new Error("PNG has no size");
  if (interlace) throw new Error("interlaced PNG is not supported");
  if (![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error("unsupported PNG bit depth");

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`unsupported PNG color type ${colorType}`);
  if (colorType === 3 && !palette) throw new Error("PNG palette is missing");

  const bitsPerPixel = channels * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const filterBpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const raw = inflateSync(Buffer.concat(idat));
  const stride = rowBytes + 1;
  if (raw.length < stride * height) throw new Error("PNG image data is truncated");

  // Undo the per-row PNG filters.
  const out = Buffer.alloc(rowBytes * height);
  let previous = Buffer.alloc(rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride];
    const line = raw.subarray(y * stride + 1, y * stride + 1 + rowBytes);
    const cur = out.subarray(y * rowBytes, (y + 1) * rowBytes);

    for (let x = 0; x < rowBytes; x++) {
      const a = x >= filterBpp ? cur[x - filterBpp] : 0;
      const b = previous[x];
      const c = x >= filterBpp ? previous[x - filterBpp] : 0;
      let value = line[x];

      if (filter === 0) {
        // none
      } else if (filter === 1) {
        value += a;
      } else if (filter === 2) {
        value += b;
      } else if (filter === 3) {
        value += (a + b) >> 1;
      } else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else {
        throw new Error(`unknown PNG filter ${filter}`);
      }
      cur[x] = value & 0xff;
    }
    previous = cur;
  }

  const lines = [];
  for (let y = 0; y < height; y++) {
    lines.push(out.subarray(y * rowBytes, (y + 1) * rowBytes));
  }

  function sample(row, index) {
    if (bitDepth === 8) return row[index];
    if (bitDepth === 16) return (row[index * 2] << 8) | row[index * 2 + 1];
    const bit = index * bitDepth;
    const shift = 8 - bitDepth - (bit & 7);
    return (row[bit >> 3] >> shift) & ((1 << bitDepth) - 1);
  }

  const sampleMax = (1 << bitDepth) - 1;
  const to255 = (value) => Math.round((value * 255) / sampleMax);

  function luminance(x, y) {
    const row = lines[y];
    const base = x * channels;
    let r;
    let g;
    let b;
    let alpha = 255;

    if (colorType === 0) {
      r = g = b = to255(sample(row, base));
    } else if (colorType === 2) {
      r = to255(sample(row, base));
      g = to255(sample(row, base + 1));
      b = to255(sample(row, base + 2));
    } else if (colorType === 3) {
      const entry = palette[sample(row, base)];
      if (!entry) throw new Error("bad PNG palette index");
      [r, g, b] = entry;
    } else if (colorType === 4) {
      g = to255(sample(row, base));
      r = b = g;
      alpha = to255(sample(row, base + 1));
    } else {
      r = to255(sample(row, base));
      g = to255(sample(row, base + 1));
      b = to255(sample(row, base + 2));
      alpha = to255(sample(row, base + 3));
    }

    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return (lum * alpha + 255 * (255 - alpha)) / 255;
  }

  return {
    width,
    height,
    isDark(x, y) {
      if (x < 0 || y < 0 || x >= width || y >= height) return false;
      return luminance(x, y) < 128;
    },
  };
}

function extractQrModules(png) {
  let minX = png.width;
  let minY = png.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      if (!png.isDark(x, y)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0) throw new Error("QR image is blank");

  // The solid top edge of the top-left finder pattern is 7 modules wide.
  let finderRun = 0;
  while (minX + finderRun < png.width && png.isDark(minX + finderRun, minY)) {
    finderRun++;
  }
  if (finderRun < 7) throw new Error("could not find the QR finder pattern");

  let moduleSize = finderRun / 7;
  const spanX = maxX - minX + 1;
  const spanY = maxY - minY + 1;
  const modules = Math.round(spanX / moduleSize);

  // QR versions are 21, 25, 29, ... modules wide.
  if (modules < 21 || modules > 177 || (modules - 21) % 4 !== 0) {
    throw new Error(`unexpected QR size (${modules} modules)`);
  }

  moduleSize = spanX / modules;
  if (Math.abs(spanY / moduleSize - modules) > 0.5) {
    throw new Error("QR image is not square");
  }

  const grid = Array.from({ length: modules }, () => new Uint8Array(modules));
  for (let row = 0; row < modules; row++) {
    const y = Math.floor(minY + (row + 0.5) * moduleSize);
    for (let col = 0; col < modules; col++) {
      const x = Math.floor(minX + (col + 0.5) * moduleSize);
      grid[row][col] = png.isDark(x, y) ? 1 : 0;
    }
  }

  const finder = [
    [1, 1, 1, 1, 1, 1, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 0, 1, 1, 1, 0, 1],
    [1, 0, 1, 1, 1, 0, 1],
    [1, 0, 1, 1, 1, 0, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 1, 1, 1, 1, 1, 1],
  ];
  const isFinder = (row, col) =>
    finder.every((line, dy) =>
      line.every((value, dx) => grid[row + dy][col + dx] === value)
    );

  if (
    !isFinder(0, 0) ||
    !isFinder(0, modules - 7) ||
    !isFinder(modules - 7, 0)
  ) {
    throw new Error("QR finder patterns are not readable");
  }

  return grid;
}

function renderQrTerminal(grid) {
  const quiet = 4; // required white border around the QR
  const size = grid.length + quiet * 2;
  const at = (x, y) =>
    x >= quiet && y >= quiet && x < quiet + grid.length && y < quiet + grid.length
      ? grid[y - quiet][x - quiet]
      : 0;

  const lines = [];
  for (let y = 0; y < size; y += 2) {
    // Black foreground on a white background, so the symbol stays scannable
    // even when the terminal uses a dark theme.
    let line = "\x1b[30;47m";
    for (let x = 0; x < size; x++) {
      const top = at(x, y);
      const bottom = y + 1 < size ? at(x, y + 1) : 0;
      line += top ? (bottom ? "\u2588" : "\u2580") : bottom ? "\u2584" : " ";
    }
    lines.push(line + "\x1b[0m");
  }
  return lines.join("\n");
}

async function fetchOrderQr(orderNumber, attempts = 6) {
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const data = await api(`/api/orderQR?ordno=${encodeURIComponent(orderNumber)}`);
      const base64 = String(data)
        .replace(/^"|"$/g, "")
        .replace(/^data:image\/[a-z]+;base64,/i, "")
        .replace(/\s+/g, "");
      if (base64.length < 100) throw new Error("QR response was empty");

      const png = Buffer.from(base64, "base64");
      if (png.length < 100 || png.readUInt32BE(0) !== PNG_SIGNATURE) {
        throw new Error("QR response was not a PNG");
      }
      return png;
    } catch (err) {
      lastError = err;
      if (attempt < attempts) await sleep(1500);
    }
  }

  throw lastError;
}

async function printOrderQr(orderNumber) {
  console.log("\nFetching the order QR from the orders menu...");

  try {
    const png = await fetchOrderQr(orderNumber);
    const dir = ORDERS_DIR;
    mkdirSync(dir, { recursive: true });

    const safeName = String(orderNumber).replace(/[^A-Za-z0-9_-]/g, "_");
    const file = new URL(`order-${safeName}-qr.png`, dir);
    writeFileSync(file, png);

    let drawn = false;
    try {
      const grid = extractQrModules(decodePng(png));
      console.log(`\nOrder QR (order ${orderNumber}):\n`);
      console.log(renderQrTerminal(grid));
      drawn = true;
    } catch (err) {
      console.warn(`  Could not draw the QR in this terminal: ${err.message}`);
    }

    console.log(`\nQR image saved to: ${fileURLToPath(file)}`);
    if (!drawn) console.log("Open that PNG to scan it.");
  } catch (err) {
    console.warn(`\nCould not fetch the order QR: ${err.message}`);
    console.warn(`Open ${SITE_URL}/history and select this order to view its QR.`);
  }
}

async function runStatus(opts) {
  const ctx = resolveContext(opts.sessionOverride);

  console.log(
    `\n[${clock()}] Status: ${SESSION_NAMES[ctx.session]} menu, ${ctx.odt} (${ctx.weekday})`
  );

  const session = await ensureSession(opts.loginId, opts.pin);
  console.log(`  Account : ${session.name} (${session.regNo})`);
  console.log(`  Session : ${SESSION_NAMES[ctx.session]} (${ctx.odt})`);

  const balance = await getBalance(session.regNo);
  console.log(`  Wallet  : ${balance === null ? "unavailable" : money(balance)}`);

  try {
    const last = readOrderState()?.lastOrder;
    if (!last) {
      console.log("  Last    : no paid order recorded by this bot.");
    } else if (last.loginId && last.loginId !== session.regNo) {
      console.log(`  Last    : ${guardDetails(last)} (different login).`);
    } else {
      console.log(`  Last    : ${guardDetails(last)}.`);
      const guard = evaluateGuard(last, ctx, session.regNo, opts.cooldownMinutes);
      console.log(
        guard
          ? `  Guard   : a real run would stop — ${guard.reason} (use --force).`
          : "  Guard   : no paid order for this session; a real run is allowed."
      );
    }
  } catch (err) {
    console.warn(`  State   : ${err.message}`);
  }

  let menu;
  try {
    menu = await getMenu(session.internalId, ctx.session, ctx.odt);
  } catch (err) {
    console.warn(`  Menu    : unavailable — ${err.message}`);
    return "status";
  }

  if (menu.length === 0) {
    console.log(
      `  Menu    : empty (the ${SESSION_NAMES[ctx.session]} session may not have started).`
    );
    return "status";
  }
  console.log(`  Menu    : ${menu.length} item(s) available.`);

  if (!opts.productQuery) return "status";

  const matches = searchMenu(menu, opts.productQuery);
  if (matches.length === 0) {
    console.log(`  Item    : "${opts.productQuery}" is NOT on the current menu.`);
    return "status";
  }
  if (matches.length > 1) {
    console.log(`  Item    : ${matches.length} items match "${opts.productQuery}":`);
    printMenu(matches);
    return "status";
  }

  const item = matches[0];
  const total = round2(item.price * opts.qty);
  console.log(`  Item    : ${item.name}`);
  if (item.sub && item.sub !== item.name) console.log(`  Desc    : ${item.sub}`);
  if (item.stall) console.log(`  Stall   : ${item.stall}`);
  console.log(`  Price   : ${money(item.price)} x${opts.qty} = ${money(total)}`);
  console.log(`  Stock   : ${item.stock < 999 ? `${item.stock} left` : "available"}`);
  if (balance !== null) {
    const shortfall = round2(total - balance);
    console.log(
      `  Enough  : ${shortfall <= 0 ? "yes" : `NO — top up ${money(shortfall)}`}`
    );
  }

  return "status";
}

async function getOrderNumber(internalId) {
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

function buildOrderPayload(item, qty, ctx, session, orderNumber) {
  const amount = round2(item.price * qty);

  // Exactly one line item. Nothing else is ever sent to the server, so the
  // order contains only the requested product and only the requested quantity.
  return {
    items: [
      {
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
      },
    ],
    OrderNumber: orderNumber,
    TableNo: "1",
    ItemTotal: amount.toFixed(2),
    OutLetId: "2",
    MobileNo: session.internalId,
    RefNo: "",
  };
}

async function insertOrder(payload) {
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

async function payOrder(session, orderNumber, amount) {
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

async function runAttempt(opts) {
  if (paidOrder) {
    throw new FatalError(
      `Order ${paidOrder} is already paid. Refusing to place a second order.`
    );
  }

  const ctx = resolveContext(opts.sessionOverride);

  console.log(
    `\n[${clock()}] ${opts.logTag}: ${SESSION_NAMES[ctx.session]} menu, ${ctx.odt} (${ctx.weekday}), looking for "${opts.productQuery}"...`
  );

  const session = await ensureSession(opts.loginId, opts.pin);

  if (!opts.force && !opts.list && !opts.dryRun) {
    checkOrderGuard(
      readOrderState()?.lastOrder,
      ctx,
      session.regNo,
      opts.cooldownMinutes
    );
  }

  const menu = await getMenu(session.internalId, ctx.session, ctx.odt);

  if (menu.length === 0) {
    throw new RetryableError(
      `The ${SESSION_NAMES[ctx.session]} menu is empty (session may not have started).`
    );
  }

  if (opts.list) {
    printMenu(menu);
    return "listed";
  }

  const matches = searchMenu(menu, opts.productQuery);
  if (matches.length === 0) {
    throw new RetryableError(
      `No item matching "${opts.productQuery}" (${menu.length} items on the menu).`
    );
  }
  if (matches.length > 1 && !opts.first) {
    console.log(`\nMultiple items match "${opts.productQuery}":`);
    printMenu(matches);
    throw new FatalError("Be more specific, or pass --first to pick the first match.");
  }

  const item = matches[0];
  if (!item.pid || !item.sku || !item.tb) {
    throw new RetryableError(
      "Item is missing menu IDs (probably outdated). Will check again."
    );
  }
  if (item.stock <= 0) {
    throw new RetryableError(`"${item.name}" is out of stock.`);
  }
  if (opts.qty > item.stock) {
    throw new RetryableError(`Only ${item.stock} of "${item.name}" left (asked for ${opts.qty}).`);
  }

  const total = round2(item.price * opts.qty);
  const balance = await getBalance(session.regNo);

  console.log("\n=== Order ===");
  console.log(`Item  : ${item.name} x${opts.qty} @ ${money(item.price)}`);
  console.log(`Cart  : only this item (quantity ${opts.qty}), nothing else`);
  if (item.stall) console.log(`Stall : ${item.stall}`);
  console.log(`Total : ${money(total)}`);
  if (balance !== null) {
    console.log(`Wallet: ${money(balance)}${balance < total ? "  ** insufficient **" : ""}`);
  }

  notify(
    "item-found",
    `FoodPark: ${item.name} is available`,
    `${item.name} x${opts.qty} for ${money(total)} is on the menu.`,
    { desktop: opts.notifyDesktop }
  );

  if (opts.dryRun) {
    console.log("\nDry run: nothing was ordered.");
    return "dry";
  }

  if (balance !== null && balance < total) {
    notify(
      "low-balance",
      "FoodPark: wallet balance too low",
      `Need ${money(total)} but the wallet has ${money(balance)}. Top up and run again.`,
      { desktop: opts.notifyDesktop }
    );
    throw new FatalError(
      `Wallet balance ${money(balance)} is less than the order total ${money(total)}. ` +
        `Top up the wallet and run again. Nothing was ordered.`
    );
  }

  if (!opts.autoConfirm) {
    if (!input.isTTY) {
      throw new FatalError("Not a TTY. Pass --yes to confirm non-interactively.");
    }
    const rl = createInterface({ input, output });
    const answer = (await rl.question(`\nPlace this order and pay ${money(total)}? [y/N] `))
      .trim()
      .toLowerCase();
    rl.close();
    if (answer !== "y" && answer !== "yes") {
      console.log("Aborted. No order placed.");
      return "aborted";
    }
  }

  // From the moment an order number is reserved, any failure is fatal. The
  // insert may already have reached the server, so retrying could place a
  // second, duplicate order. The website itself warns "do not place it again".
  let orderNumber = null;
  try {
    orderNumber = await getOrderNumber(session.internalId);
    console.log(`Order number: ${orderNumber}`);
    console.log(`Inserting 1 item: ${item.name} x${opts.qty} (nothing else)...`);
    await insertOrder(buildOrderPayload(item, opts.qty, ctx, session, orderNumber));

    console.log("Paying...");
    await payOrder(session, orderNumber, total);

    // Payment is final from here on: never allow another order.
    paidOrder = orderNumber;

    writeOrderState({
      loginId: session.regNo,
      orderNumber,
      paidAt: new Date().toISOString(),
      date: ctx.odt,
      sessionNo: String(ctx.session),
      session: SESSION_NAMES[ctx.session],
      item: item.name,
      qty: opts.qty,
      total,
    });

    notify(
      "order-paid",
      `FoodPark: order ${orderNumber} paid`,
      `${item.name} x${opts.qty} for ${money(total)}. Your QR is ready.`,
      { desktop: opts.notifyDesktop }
    );
  } catch (err) {
    if (orderNumber) {
      notify(
        "order-failed",
        "FoodPark: order needs attention",
        `Order ${orderNumber} may exist, but payment did not complete: ${err.message}`,
        { desktop: opts.notifyDesktop }
      );
      throw new FatalError(
        `Stopped after reserving order ${orderNumber}: ${err.message}\n` +
          `That order may already exist, so the bot will NOT retry. ` +
          `Check ${SITE_URL}/history before running it again.`
      );
    }
    throw err;
  }

  console.log("\nOrder placed and paid.");
  console.log(`  Order no  : ${orderNumber}`);
  console.log(`  Paid      : ${money(total)}`);

  await printOrderQr(orderNumber);

  console.log("\nDone. The bot has stopped and will not place another order.");
  return "ordered";
}

function isNonRetryable(err) {
  if (err instanceof FatalError) return true;
  const status = err?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429 && status !== 408;
}

async function main() {
  if (values.help) {
    console.log(HELP);
    return;
  }

  const statusMode = values.status;
  const watch = !values.once && !values.list && !statusMode;
  const rawInterval = Number(values.interval ?? envValue("INTERVAL") ?? 10);
  const interval = Math.floor(rawInterval);

  if (!Number.isFinite(interval) || interval < 1) {
    throw new FatalError(`Invalid interval "${values.interval ?? envValue("INTERVAL")}".`);
  }

  const rawCooldown = Number(values.cooldown ?? envValue("COOLDOWN_MINUTES") ?? 0);
  const cooldownMinutes = Math.floor(rawCooldown);
  if (!Number.isFinite(cooldownMinutes) || cooldownMinutes < 0) {
    throw new FatalError(
      `Invalid cooldown "${values.cooldown ?? envValue("COOLDOWN_MINUTES")}".`
    );
  }

  const productQuery = (
    values.product ||
    positionals.join(" ").trim() ||
    envValue("PRODUCT") ||
    ""
  ).trim();
  const qty = Number(values.qty ?? envValue("QTY") ?? 1);
  const sessionOverride = values.session || envValue("SESSION") || undefined;
  const autoConfirm = values.yes || /^(1|true|yes)$/i.test(envValue("AUTO_CONFIRM") ?? "");
  const notifyDesktop = values.notify || /^(1|true|yes)$/i.test(envValue("NOTIFY") ?? "");

  if (!productQuery && !values.list && !statusMode) {
    console.log(HELP);
    throw new FatalError(
      'Tell me what to order, e.g. node bot.js "Masala Dosa".'
    );
  }
  if (!Number.isInteger(qty) || qty < 1) {
    throw new FatalError(`Invalid quantity "${values.qty ?? envValue("QTY")}".`);
  }

  if (statusMode) {
    const { loginId, pin } = getCredentials();
    if (!loginId || !pin) {
      throw new FatalError("Edit .env and set LOGIN_ID and PIN first.");
    }
    await runStatus({
      loginId,
      pin,
      productQuery,
      qty,
      sessionOverride,
      cooldownMinutes,
    });
    return;
  }

  // A real order run holds a lock for its entire lifetime (including the
  // wait), so two terminals cannot both place an order.
  const ordering = !values.list && !values["dry-run"];
  if (ordering) {
    const startupCtx = resolveContext(sessionOverride);
    acquireLock();

    if (!values.force) {
      const { loginId } = getCredentials();
      if (loginId) {
        checkOrderGuard(
          readOrderState()?.lastOrder,
          startupCtx,
          loginId,
          cooldownMinutes
        );
      }
    }
  }

  let attempt = 0;

  for (;;) {
    attempt += 1;
    const { loginId, pin } = getCredentials();

    if (!loginId || !pin) {
      if (!watch) {
        throw new FatalError("Edit .env and set LOGIN_ID and PIN first.");
      }
      console.log(
        `\n[${clock()}] Waiting for LOGIN_ID and PIN in .env (attempt ${attempt}).`
      );
      if (attempt === 1) {
        console.log("  Fill them in .env; this process re-reads the file automatically.");
      }
      await sleep(interval * 1000);
      continue;
    }

    const attemptStartedAt = Date.now();

    try {
      await runAttempt({
        loginId,
        pin,
        productQuery,
        qty,
        sessionOverride,
        autoConfirm,
        first: values.first,
        dryRun: values["dry-run"],
        list: values.list,
        force: values.force,
        cooldownMinutes,
        notifyDesktop,
        logTag: `Attempt ${attempt}`,
      });
      return;
    } catch (err) {
      if (!watch || isNonRetryable(err)) throw err;

      const elapsed = Date.now() - attemptStartedAt;
      const waitMs = Math.max(0, interval * 1000 - elapsed);
      console.log(`  Not ready: ${err.message}`);
      console.log(`  Next check in ${Math.ceil(waitMs / 1000)}s. Press Ctrl+C to stop.`);
      await sleep(waitMs);
    }
  }
}

export { decodePng, extractQrModules, renderQrTerminal };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`\nERROR: ${err.message}`);
    process.exitCode = 1;
  });
}
