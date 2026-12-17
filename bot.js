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
import { mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { inflateSync } from "node:zlib";
import {
  ORDERS_DIR,
  SITE_URL,
  SESSION_NAMES,
  FatalError,
  RetryableError,
  api,
  clock,
  round2,
  money,
  sleep,
  envValue,
  getCredentials,
  resolveContext,
  ensureSession,
  getMenu,
  parseFallbackOrder,
  chooseFallbackItem,
  printMenu,
  printAvailableMenu,
  getBalance,
  readOrderState,
  writeOrderState,
  guardDetails,
  evaluateGuard,
  checkOrderGuard,
  acquireLock,
  getOrderNumber,
  buildOrderPayload,
  insertOrder,
  payOrder,
  isNonRetryable,
} from "./foodpark.js";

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
  node bot.js "Masala Dosa | Idli" --qty 1,2 --yes
                                         # try choices left to right, order one
                                         # (quote the whole expression)
  node bot.js "Dosa" --once              # single check, then exit
  node bot.js "Dosa" --dry-run           # wait, but do not order
  node bot.js --status "Dosa"            # login/wallet/menu check, no order
  node bot.js --list                     # show today's menu (one shot)

Options:
  -p, --product <name>   Item to search for (or pass as argument)
  -q, --qty <n>          Quantity (default 1). For fallback choices use
                         one per item, e.g. --qty 1,2,1, or one for all
  -s, --session <1-4>    Force session: 1 Breakfast, 2 Lunch, 3 Snacks, 4 Dinner
  -i, --interval <sec>   Seconds between checks (default 10)
      --status           Show login, wallet, last order and item status; exit
  -f, --force            Ignore the saved-order guard (same session / cooldown)
      --cooldown <min>   Extra guard: block if the last order was < N min ago
      --once             Check once and exit on failure
      --list             List in-stock names and stock, lowest stock first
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

function describeOutcome(outcome) {
  switch (outcome.result) {
    case "not_found":
      return `"${outcome.query}" is not on the menu`;
    case "invalid_item":
      return `"${outcome.item?.name ?? outcome.query}" is missing menu IDs`;
    case "invalid_price":
      return `"${outcome.item?.name ?? outcome.query}" has an invalid price`;
    case "out_of_stock":
      return `"${outcome.item?.name ?? outcome.query}" is out of stock`;
    case "stock_short":
      return `only ${outcome.item?.stock ?? 0} of "${
        outcome.item?.name ?? outcome.query
      }" left (asked for ${outcome.qty})`;
    default:
      return outcome.result;
  }
}

function unavailableMessage(choice, alternatives, menu) {
  if (alternatives.length === 1) {
    const outcome = choice.outcomes[0];
    if (outcome.result === "not_found") {
      return `No item matching "${outcome.query}" (${menu.length} items on the menu).`;
    }
    if (outcome.result === "stock_short") {
      return `Only ${outcome.item.stock} of "${outcome.item.name}" left (asked for ${outcome.qty}).`;
    }
    if (outcome.result === "out_of_stock") {
      return `"${outcome.item.name}" is out of stock.`;
    }
    return "Item is missing menu IDs or price (probably outdated). Will check again.";
  }
  const details = choice.outcomes
    .map((outcome) => `${outcome.query} x${outcome.qty}: ${describeOutcome(outcome)}`)
    .join("; ");
  return `No alternative is available (${details}).`;
}

function printAmbiguous(ambiguous) {
  console.log(`\nMultiple items match "${ambiguous.query}":`);
  printMenu(ambiguous.matches);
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

  if (!opts.alternatives?.length) return "status";

  const choice = chooseFallbackItem(menu, opts.alternatives, { first: opts.first });
  if (choice.ambiguous) {
    printAmbiguous(choice.ambiguous);
    return "status";
  }

  for (const outcome of choice.outcomes) {
    const detail =
      outcome.result === "available"
        ? `available — ${outcome.item.name}`
        : describeOutcome(outcome);
    console.log(`  Check   : ${outcome.query} x${outcome.qty} — ${detail}`);
  }
  if (!choice.selected) return "status";

  const item = choice.selected.item;
  const qty = choice.selected.qty;
  const total = round2(item.price * qty);
  console.log(`  Item    : ${item.name} x${qty} (selected)`);
  if (item.sub && item.sub !== item.name) console.log(`  Desc    : ${item.sub}`);
  if (item.stall) console.log(`  Stall   : ${item.stall}`);
  console.log(`  Price   : ${money(item.price)} x${qty} = ${money(total)}`);
  console.log(`  Stock   : ${item.stock < 999 ? `${item.stock} left` : "available"}`);
  if (balance !== null) {
    const shortfall = round2(total - balance);
    console.log(
      `  Enough  : ${shortfall <= 0 ? "yes" : `NO — top up ${money(shortfall)}`}`
    );
  }

  return "status";
}

// Payment is final for the process: set after a successful payment.
let paidOrder = null;

async function runAttempt(opts) {
  if (paidOrder) {
    throw new FatalError(
      `Order ${paidOrder} is already paid. Refusing to place a second order.`
    );
  }

  const ctx = resolveContext(opts.sessionOverride);

  const wanted = opts.alternatives
    .map((alternative) => `${alternative.query} x${alternative.qty}`)
    .join(" | ");
  const wantedText =
    opts.alternatives.length > 1
      ? wanted
      : opts.alternatives.length === 1
        ? `"${opts.alternatives[0].query}"`
        : "menu";
  console.log(
    `\n[${clock()}] ${opts.logTag}: ${SESSION_NAMES[ctx.session]} menu, ${ctx.odt} (${ctx.weekday}), looking for ${wantedText}...`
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
    const count = printAvailableMenu(menu);
    if (count === 0) console.log("No items are currently in stock.");
    return "listed";
  }

  const choice = chooseFallbackItem(menu, opts.alternatives, { first: opts.first });
  if (choice.ambiguous) {
    printAmbiguous(choice.ambiguous);
    throw new FatalError("Be more specific, or pass --first to pick the first match.");
  }
  if (!choice.selected) {
    throw new RetryableError(unavailableMessage(choice, opts.alternatives, menu));
  }

  for (const skipped of choice.outcomes.slice(0, -1)) {
    if (opts.alternatives.length > 1) {
      console.log(
        `  ${skipped.query} x${skipped.qty} not ready: ${describeOutcome(skipped)}. Trying next choice.`
      );
    }
  }

  const item = choice.selected.item;
  const qty = choice.selected.qty;
  if (opts.alternatives.length > 1) {
    console.log(`  Selected: ${item.name} x${qty} (priority ${choice.outcomes.length}/${opts.alternatives.length}).`);
  }

  const total = round2(item.price * qty);
  const balance = await getBalance(session.regNo);

  console.log("\n=== Order ===");
  console.log(`Item  : ${item.name} x${qty} @ ${money(item.price)}`);
  console.log(`Cart  : only this item (quantity ${qty}), nothing else`);
  if (item.stall) console.log(`Stall : ${item.stall}`);
  console.log(`Total : ${money(total)}`);
  if (balance !== null) {
    console.log(`Wallet: ${money(balance)}${balance < total ? "  ** insufficient **" : ""}`);
  }

  notify(
    "item-found",
    `FoodPark: ${item.name} is available`,
    `${item.name} x${qty} for ${money(total)} is on the menu.`,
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
    console.log(`Inserting 1 item: ${item.name} x${qty} (nothing else)...`);
    await insertOrder(
      buildOrderPayload([{ item, qty: qty }], ctx, session, orderNumber)
    );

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
      qty: qty,
      total,
    });

    notify(
      "order-paid",
      `FoodPark: order ${orderNumber} paid`,
      `${item.name} x${qty} for ${money(total)}. Your QR is ready.`,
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

  const productExpression = (
    values.product ||
    positionals.join(" ").trim() ||
    envValue("PRODUCT") ||
    ""
  ).trim();
  const rawQty = values.qty ?? envValue("QTY");
  const alternatives = productExpression
    ? parseFallbackOrder(productExpression, rawQty)
    : [];
  const sessionOverride = values.session || envValue("SESSION") || undefined;
  const autoConfirm = values.yes || /^(1|true|yes)$/i.test(envValue("AUTO_CONFIRM") ?? "");
  const notifyDesktop = values.notify || /^(1|true|yes)$/i.test(envValue("NOTIFY") ?? "");

  if (!productExpression && !values.list && !statusMode) {
    console.log(HELP);
    throw new FatalError(
      'Tell me what to order, e.g. node bot.js "Masala Dosa".'
    );
  }

  if (statusMode) {
    const { loginId, pin } = getCredentials();
    if (!loginId || !pin) {
      throw new FatalError("Edit .env and set LOGIN_ID and PIN first.");
    }
    await runStatus({
      loginId,
      pin,
      alternatives,
      first: values.first,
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
        alternatives,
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
