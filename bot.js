#!/usr/bin/env node
/**
 * FoodParkCC order bot
 * Talks to the same JSON API as https://foodparkcc.pages.dev
 *
 * Node.js 20.12+ (native fetch, util.parseArgs). No npm dependencies.
 */

import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 20 || (nodeMajor === 20 && nodeMinor < 12)) {
  console.error(`Node.js 20.12+ is required (you have ${process.versions.node}).`);
  process.exit(1);
}

// Load .env if present. Existing environment variables win.
try {
  process.loadEnvFile(fileURLToPath(new URL(".env", import.meta.url)));
} catch {
  /* no .env, use real environment variables */
}

const API_BASE = process.env.FOODPARK_API ?? "https://foodparkcc.fpcc.workers.dev";
const SITE_URL = "https://foodparkcc.pages.dev";
const SESSION_NAMES = { 1: "Breakfast", 2: "Lunch", 3: "Snacks", 4: "Dinner" };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    product: { type: "string", short: "p" },
    qty: { type: "string", short: "q" },
    session: { type: "string", short: "s" },
    list: { type: "boolean", default: false },
    first: { type: "boolean", default: false },
    "dry-run": { type: "boolean", short: "d", default: false },
    yes: { type: "boolean", short: "y", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const HELP = `
FoodParkCC order bot

Usage:
  node bot.js "Masala Dosa"              # asks before paying
  node bot.js "Masala Dosa" --yes        # fully automatic
  node bot.js "Dosa" --qty 2 --yes
  node bot.js --list                     # show today's menu
  node bot.js "Dosa" --dry-run           # price/stock check only

Options:
  -p, --product <name>   Item to search for (or pass as argument)
  -q, --qty <n>          Quantity (default 1)
  -s, --session <1-4>    Force session: 1 Breakfast, 2 Lunch, 3 Snacks, 4 Dinner
      --list             List menu items and exit
      --first            Take the first match instead of failing on ambiguity
  -d, --dry-run          Do everything except placing/paying
  -y, --yes              Skip the confirmation prompt
  -h, --help             Show this help

Environment (.env):
  LOGIN_ID               Your FoodParkCC / Proodle login ID
  PIN                    Your PIN (also used by the payment step)
  PRODUCT, QTY           Optional defaults
  SESSION                Optional session override (1-4)
  AUTO_CONFIRM=true      Same as --yes
`;

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function money(n) {
  return `\u20b9${n.toFixed(2)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
  if (text.trim().startsWith("<")) throw new Error(`${path} returned HTML (blocked by Cloudflare?)`);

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
    month: "short",
    year: "numeric",
    weekday: "long",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());

  const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    day: get("day"),
    month: get("month"),
    year: get("year"),
    weekday: get("weekday").toUpperCase(),
    hour: Number(get("hour")),
  };
}

function resolveContext(overrideSession) {
  const p = istParts();
  const auto = p.hour < 11 ? "1" : p.hour < 15 ? "2" : p.hour < 18 ? "3" : "4";
  const session = overrideSession ?? auto;
  if (!SESSION_NAMES[session]) throw new Error(`Invalid session "${session}" (use 1-4).`);

  return {
    ...p,
    session,
    auto,
    odt: `${p.day}-${p.month}-${p.year}`,
  };
}

async function login(loginId, pin) {
  const data = await api("/api/GetOTPChecking", { MobileNo: loginId, OtpNo: pin });

  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`Login failed: ${JSON.stringify(data).slice(0, 200)}`);
  }

  const row = data[0];
  const status = String(row.OtpSts ?? "");
  if (!status.includes("Success") && !status.includes("duplicate")) {
    throw new Error(`Login rejected: ${status || "no status returned"}`);
  }

  const parts = status.split("|");
  if (parts.length <= 6) throw new Error(`Unexpected login response: ${status.slice(0, 120)}`);

  return {
    regNo: loginId,
    internalId: parts[6],
    logId: row.logid || "1",
    name: parts[5] || "Student",
    pin,
  };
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
    throw new Error(
      `Menu unavailable for this session (server said: ${JSON.stringify(raw).slice(0, 120)}).`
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
      dtstr: x.dtstr,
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
    if (Array.isArray(data) && data[0] && data[0].bal !== undefined) return Number(data[0].bal);
  } catch {
    /* balance is optional */
  }
  return null;
}

async function getOrderNumber(internalId) {
  const rows = await api("/api/GetOrderIdDetails", { MobileNo: internalId, TableNo: "1" });
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`Could not get an order number: ${JSON.stringify(rows).slice(0, 200)}`);
  }

  const orderNo = rows[0].OrderNo ?? rows[0].OrderNumber;
  if (!orderNo) throw new Error("Order number missing from server response.");
  return String(orderNo);
}

function buildOrderPayload(item, qty, ctx, session, orderNumber) {
  const amount = round2(item.price * qty);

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
        dtstr: item.dtstr,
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

  throw new Error(`Order insert failed after 4 attempts (last: ${JSON.stringify(last)}).`);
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
    throw new Error(`Payment not accepted: ${JSON.stringify(result).slice(0, 300)}`);
  }
  return result;
}

async function main() {
  if (values.help) {
    console.log(HELP);
    return;
  }

  const loginId = process.env.LOGIN_ID;
  const pin = process.env.PIN;
  const productQuery = values.product || positionals.join(" ").trim() || process.env.PRODUCT;
  const qty = Number(values.qty ?? process.env.QTY ?? 1);
  const autoConfirm = values.yes || /^(1|true|yes)$/i.test(process.env.AUTO_CONFIRM ?? "");

  if (!loginId || !pin || loginId === "your_login_id" || pin === "your_pin") {
    throw new Error("Edit .env and set LOGIN_ID and PIN first.");
  }
  if (!Number.isInteger(qty) || qty < 1) {
    throw new Error(`Invalid quantity "${values.qty ?? process.env.QTY}".`);
  }
  if (!productQuery && !values.list) {
    console.log(HELP);
    throw new Error('Tell me what to order, e.g. node bot.js "Masala Dosa".');
  }

  const ctx = resolveContext(values.session || process.env.SESSION || undefined);
  console.log(`Logging in as ${loginId}...`);
  const session = await login(loginId, pin);
  console.log(`Logged in: ${session.name} (${session.regNo})`);
  console.log(
    `Session: ${SESSION_NAMES[ctx.session]} (${ctx.session})  Date: ${ctx.odt} (${ctx.weekday})  [Asia/Kolkata]`
  );

  const menu = await getMenu(session.internalId, ctx.session, ctx.odt);
  if (menu.length === 0) {
    throw new Error("Menu is empty for this session. The session may not have started yet.");
  }

  if (values.list) {
    printMenu(menu);
    return;
  }

  const matches = searchMenu(menu, productQuery);
  if (matches.length === 0) {
    throw new Error(`No item matching "${productQuery}". Run "node bot.js --list" to see the menu.`);
  }
  if (matches.length > 1 && !values.first) {
    console.log(`\nMultiple items match "${productQuery}":`);
    printMenu(matches);
    throw new Error("Be more specific, or pass --first to pick the first match.");
  }

  const item = matches[0];
  if (!item.pid || !item.sku || !item.tb) {
    throw new Error(
      "Item is missing menu IDs (probably outdated). Try another session or list the menu again."
    );
  }
  if (item.stock <= 0) throw new Error(`"${item.name}" is out of stock.`);
  if (qty > item.stock) throw new Error(`Only ${item.stock} of "${item.name}" left.`);

  const total = round2(item.price * qty);
  const balance = await getBalance(session.regNo);

  console.log("\n=== Order ===");
  console.log(
    `Item : ${item.name} x${qty} @ ${money(item.price)}${item.stall ? `  [${item.stall}]` : ""}`
  );
  console.log(`Total: ${money(total)}`);
  if (balance !== null) {
    console.log(`Wallet: ${money(balance)}${balance < total ? "  ** may be insufficient **" : ""}`);
  }

  if (values["dry-run"]) {
    console.log("\nDry run: nothing was ordered.");
    return;
  }

  if (!autoConfirm) {
    if (!input.isTTY) throw new Error("Not a TTY. Pass --yes to confirm non-interactively.");
    const rl = createInterface({ input, output });
    const answer = (await rl.question(`\nPlace this order and pay ${money(total)}? [y/N] `))
      .trim()
      .toLowerCase();
    rl.close();
    if (answer !== "y" && answer !== "yes") {
      console.log("Aborted. No order placed.");
      return;
    }
  }

  let orderNumber = null;
  try {
    orderNumber = await getOrderNumber(session.internalId);
    console.log(`\nOrder number: ${orderNumber}`);
    console.log("Inserting items...");
    await insertOrder(buildOrderPayload(item, qty, ctx, session, orderNumber));

    console.log("Paying...");
    await payOrder(session, orderNumber, total);

    console.log("\nOrder placed.");
    console.log(`  Order no  : ${orderNumber}`);
    console.log(`  Paid      : ${money(total)}`);
    console.log(`  QR/history: ${SITE_URL}/history`);
  } catch (err) {
    if (orderNumber) {
      console.error(
        `\nWARNING: order ${orderNumber} may already exist. Do NOT re-run blindly. ` +
          `Check ${SITE_URL}/history first.`
      );
    }
    throw err;
  }
}

main().catch((err) => {
  console.error(`\nERROR: ${err.message}`);
  process.exitCode = 1;
});
