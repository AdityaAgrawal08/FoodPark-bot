#!/usr/bin/env node
/**
 * FoodParkCC order bot
 * Talks to the same JSON API as https://foodparkcc.pages.dev
 *
 * Node.js 26.15.1+ (native fetch, util.parseArgs). No npm dependencies.
 *
 * Uses a shared persistent per-session queue with the Telegram daemon. A run
 * appends its request to the queue, works through all available pending items
 * in order, pays for each available round, and prints the order QR.
 */

import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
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
  printMenu,
  printAvailableMenu,
  getBalance,
  readOrderState,
  writeOrderState,
  writeUnresolvedOrder,
  clearUnresolvedOrder,
  guardDetails,
  unresolvedDetails,
  evaluateGuard,
  checkOrderGuard,
  checkUnresolvedOrder,
  acquireLock,
  releaseLock,
  getOrderNumber,
  buildOrderPayload,
  insertOrder,
  payOrder,
  isNonRetryable,
} from "./foodpark.js";
import {
  activeQueueItems,
  buildQueueChecks,
  enqueueQueueRequest,
  groupQueueCandidates,
  inFlightQueueItems,
  needsChoiceQueueItems,
  parseQueueRequest,
  pendingQueueItems,
  performOneTimeReset,
  productIdentity,
  queuePathFor,
  readQueueFile,
  resolveQueueItem,
  updateQueueFile,
} from "./session-queue.js";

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
    add: { type: "boolean", default: false },
    run: { type: "boolean", default: false },
    "clear-unresolved": { type: "boolean", default: false },
    force: { type: "boolean", short: "f", default: false },
    cooldown: { type: "string" },
    notify: { type: "boolean", short: "n", default: false },
    "dry-run": { type: "boolean", short: "d", default: false },
    yes: { type: "boolean", short: "y", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const HELP = `
FoodParkCC order bot (shared per-session queue)

Each account/date/session has one persistent queue. A run appends its request
to that queue and works through all available pending items in order, checking
every INTERVAL seconds. Only one worker reserves an order at a time
(orders/.lock). The queue is shared with the Telegram daemon.

On the first run after this queue upgrade, previous local orders, sessions,
and queues are deleted once.

Usage:
  node bot.js "Masala Dosa" --yes         # enqueue and work the queue
  node bot.js "Dosa" --qty 2 --yes
  node bot.js "Masala Dosa | Idli" --qty 1,2 --yes
                                         # one request, two ordered items in order
  node bot.js "Roti" --qty 1 --add       # append to the current queue and exit
  node bot.js --run                      # work the existing queue without adding
  node bot.js "Dosa" --once              # one check round, then exit
  node bot.js "Dosa" --dry-run           # enqueue, check once, do not order
  node bot.js --status                   # queue/login/wallet/menu check; no order
  node bot.js --list                     # in-stock names and stock (one shot)
  node bot.js --clear-unresolved         # after checking History, clear guard

Options:
  -p, --product <name>   Item(s) to queue; separate items with |
  -q, --qty <n>          Quantity (default 1). Use one per | item, e.g.
                         --qty 1,2,3, or one quantity for every item
  -s, --session <1-4>    Force session: 1 Breakfast, 2 Lunch, 3 Snacks, 4 Dinner
  -i, --interval <sec>   Seconds between queue checks (default 10)
      --status           Show login, wallet, guard, queue and menu; exit
  -f, --force            Bypass only the optional cooldown guard
      --cooldown <min>   Extra guard: block if the last order was < N min ago
      --once             Run one check round and exit
      --list             List in-stock names and stock, lowest stock first
      --first            Take the first match instead of stopping on ambiguity
      --add              Append the request to the queue and exit
      --run              Process the existing queue without adding items
      --clear-unresolved Clear the local unresolved-order guard after History
  -d, --dry-run          Check one round without placing or paying
  -n, --notify           Desktop notification via notify-send
  -y, --yes              Skip the confirmation prompt
  -h, --help             Show this help

Queue items stay pending while out of stock and are ordered when available.
Every round uses a fresh menu snapshot and rechecks stock, price and wallet
balance immediately before reserving an order number. If an order number is
reserved and insert/payment fails, the bot records an unresolved-order guard
and refuses further ordering until --clear-unresolved is run.

Environment (.env):
  LOGIN_ID               Your FoodParkCC / Proodle login ID
  PIN                    Your PIN (also used by the payment step)
  PRODUCT, QTY           Optional defaults
  SESSION                Optional session override (1-4)
  INTERVAL               Optional retry interval in seconds
  COOLDOWN_MINUTES       Optional cooldown (default 0)
  JOB_MAX_MINUTES        Queue deadline cap (default 1440, also capped at midnight)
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
  const query = outcome.query ?? outcome.queueItem?.query;
  const qty = outcome.qty ?? outcome.queueItem?.qty;
  switch (outcome.result) {
    case "not_found":
      return `"${query}" is not on the menu`;
    case "invalid_item":
      return `"${outcome.item?.name ?? query}" is missing menu IDs`;
    case "invalid_price":
      return `"${outcome.item?.name ?? query}" has an invalid price`;
    case "out_of_stock":
      return `"${outcome.item?.name ?? query}" is out of stock`;
    case "stock_short":
      return `only ${outcome.item?.stock ?? 0} of "${
        outcome.item?.name ?? query
      }" left (asked for ${qty})`;
    case "ambiguous":
      return `"${query}" matches ${outcome.matchCount ?? "several"} items`;
    case "qty_cap":
      return `quantity for "${query}" exceeds the configured cap`;
    default:
      return outcome.result;
  }
}

// ---------------------------------------------------------------------------
// Shared session queue helpers
// ---------------------------------------------------------------------------

function queueContext(sessionOverride) {
  const creds = getCredentials();
  if (!creds.loginId || !creds.pin) {
    throw new FatalError("Edit .env and set LOGIN_ID and PIN first.");
  }
  const ctx = resolveContext(sessionOverride);
  return { creds, ctx, path: queuePathFor(ctx, creds.loginId) };
}

function displayQueueItem(item) {
  if (
    item.selectedName &&
    String(item.selectedName).trim().replace(/\s+/g, " ").toLowerCase() !==
      item.key
  ) {
    return `${item.query} → ${item.selectedName}`;
  }
  return item.query;
}

function formatQueue(queue) {
  const lines = [];
  lines.push(`Queue ${queue.queueId}: ${queue.status} (${queue.phase})`);
  const pending = pendingQueueItems(queue);
  const waiting = needsChoiceQueueItems(queue);
  const inFlight = inFlightQueueItems(queue);
  const ordered = queue.items.filter((item) => item.status === "ordered");

  if (pending.length) {
    lines.push("Pending:");
    for (const item of pending) {
      const check = item.lastCheck;
      lines.push(
        `- ${displayQueueItem(item)} x${item.qty}` +
          (check?.result ? ` — ${check.result}` : "")
      );
    }
  } else {
    lines.push("Pending: none");
  }

  if (waiting.length) {
    lines.push("Needs choice:");
    for (const item of waiting) {
      lines.push(`- [line ${item.lineId}] ${displayQueueItem(item)} x${item.qty}`);
      for (const [index, choice] of (item.choices ?? []).entries()) {
        lines.push(
          `  ${index + 1}. ${choice.name} — ${money(Number(choice.price) || 0)}`
        );
      }
    }
  }

  if (inFlight.length) {
    lines.push("In flight:");
    for (const item of inFlight) {
      lines.push(`- ${displayQueueItem(item)} x${item.qty}`);
    }
  }

  if (ordered.length) {
    lines.push("Ordered:");
    for (const item of ordered) {
      lines.push(
        `- ${displayQueueItem(item)} x${item.qty} — order ${item.orderNumber ?? "?"}`
      );
    }
  }

  if (queue.payments?.length) {
    lines.push("Payments:");
    for (const payment of queue.payments) {
      lines.push(
        `- order ${payment.orderNumber}: ${money(Number(payment.total) || 0)}`
      );
    }
  }

  return lines.join("\n");
}

function printAmbiguousQueueRow(row) {
  console.log(`\nMultiple items match "${row.queueItem.query}":`);
  printMenu(row.matches);
}

async function runStatus(opts) {
  const { creds, ctx, path } = queueContext(opts.sessionOverride);

  console.log(
    `\n[${clock()}] Status: ${SESSION_NAMES[ctx.session]} menu, ${ctx.odt} (${ctx.weekday})`
  );

  const session = await ensureSession(creds.loginId, creds.pin);
  console.log(`  Account : ${session.name} (${session.regNo})`);
  console.log(`  Session : ${SESSION_NAMES[ctx.session]} (${ctx.odt})`);

  const balance = await getBalance(session.regNo);
  console.log(`  Wallet  : ${balance === null ? "unavailable" : money(balance)}`);

  let state = null;
  try {
    state = readOrderState();
  } catch (err) {
    console.warn(`  State   : ${err.message}`);
  }
  if (state?.unresolvedOrder) {
    console.log(
      `  Guard   : UNRESOLVED ${unresolvedDetails(state.unresolvedOrder)}. ` +
        `Check History, then run node bot.js --clear-unresolved.`
    );
  } else if (!state?.lastOrder) {
    console.log("  Guard   : no paid order recorded; ordering is allowed.");
  } else {
    const last = state.lastOrder;
    console.log(`  Last    : ${guardDetails(last)}`);
    if (last.loginId && last.loginId !== session.regNo) {
      console.log("  Guard   : last order was for a different login.");
    } else {
      const guard = evaluateGuard(last, ctx, session.regNo, opts.cooldownMinutes);
      console.log(
        guard
          ? `  Guard   : cooldown active — ${guard.reason} (use --force).`
          : "  Guard   : no blocking paid-order guard for this session."
      );
    }
  }

  const queue = readQueueFile(path);
  if (queue) {
    console.log("\n=== Queue ===");
    console.log(
      formatQueue(queue)
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")
    );
  } else {
    console.log(`  Queue   : no queue yet for ${SESSION_NAMES[ctx.session]} (${ctx.odt}).`);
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

  const lines = opts.alternatives?.length
    ? opts.alternatives
    : queue
      ? pendingQueueItems(queue).map((item) => ({
          query: item.query,
          qty: item.qty,
          selectedName: item.selectedName,
          selectedProductId: item.selectedProductId,
          first: item.first,
        }))
      : [];

  for (const line of lines) {
    const outcome = resolveQueueItem(menu, line, {
      first: Boolean(line.first || opts.first),
    });
    const detail =
      outcome.result === "available"
        ? `available — ${outcome.item.name} (${money(outcome.item.price)})`
        : describeOutcome(outcome);
    console.log(`  Check   : ${line.query} x${line.qty} — ${detail}`);
  }

  return "status";
}

// ---------------------------------------------------------------------------
// Queue worker
// ---------------------------------------------------------------------------

async function releaseInFlight(path, phase = "checking") {
  await updateQueueFile(path, async (queue) => {
    if (!queue) return {};
    for (const item of queue.items) {
      if (item.status === "in_flight") item.status = "pending";
    }
    queue.phase = phase;
    queue.currentOrderNumber = null;
    queue.updatedAt = new Date().toISOString();
    return { queue };
  });
}

function candidateKey(candidates) {
  return candidates
    .map((candidate) =>
      [
        productIdentity(candidate.item),
        candidate.item.price,
        candidate.qty,
        [...candidate.lineIds].sort((a, b) => a - b).join(","),
      ].join(":")
    )
    .sort()
    .join("|");
}

async function runQueueRound({
  creds,
  ctx,
  path,
  queue,
  opts,
  session,
}) {
  let state;
  try {
    state = readOrderState();
  } catch (err) {
    throw new FatalError(`${err.message} Check orders/state.json before ordering again.`);
  }
  checkUnresolvedOrder(state);
  if (!opts.force) {
    checkOrderGuard(state?.lastOrder, ctx, session.regNo, opts.cooldownMinutes);
  }

  let menu;
  try {
    menu = await getMenu(session.internalId, ctx.session, ctx.odt);
  } catch (err) {
    if (isNonRetryable(err)) throw err;
    console.log(`  Menu unavailable: ${err.message}`);
    return "wait";
  }
  if (menu.length === 0) {
    console.log(
      `  The ${SESSION_NAMES[ctx.session]} menu is empty (the session may not have started yet).`
    );
    return "wait";
  }

  const pending = pendingQueueItems(queue);
  const resolved = pending.map((item) =>
    resolveQueueItem(menu, item, { first: Boolean(item.first || opts.first) })
  );
  const checkedAt = new Date().toISOString();
  const checks = buildQueueChecks(resolved, checkedAt);
  const ambiguous = resolved.filter((row) => row.result === "ambiguous");
  const candidates = groupQueueCandidates(resolved, checks, {
    maxQty: opts.maxQty ?? Infinity,
  });

  await updateQueueFile(path, async (fresh) => {
    if (!fresh) return {};
    for (const item of fresh.items) {
      if (item.status === "pending" && checks.has(item.lineId)) {
        item.lastCheck = checks.get(item.lineId);
      }
    }
    fresh.lastRoundAt = checkedAt;
    fresh.updatedAt = checkedAt;
    return { queue: fresh };
  });

  if (ambiguous.length) {
    for (const row of ambiguous) printAmbiguousQueueRow(row);
    if (!opts.first) {
      throw new FatalError(
        "More than one menu item matches. Use a more specific name, or pass --first to pick the first match."
      );
    }
  }

  for (const row of resolved) {
    if (row.result !== "available") {
      console.log(
        `  Waiting: ${row.queueItem.query} x${row.queueItem.qty} — ${describeOutcome(row)}`
      );
    }
  }

  if (candidates.length === 0) {
    return "wait";
  }

  let total = round2(
    candidates.reduce(
      (sum, candidate) => sum + candidate.item.price * candidate.qty,
      0
    )
  );

  const balance = await getBalance(session.regNo);
  if (balance === null || !Number.isFinite(balance)) {
    throw new FatalError(
      "Wallet balance could not be checked. Refusing to reserve an order; nothing was ordered."
    );
  }

  console.log("\n=== Queue order round ===");
  for (const candidate of candidates) {
    console.log(
      `  ${candidate.item.name} x${candidate.qty} @ ${money(candidate.item.price)}`
    );
  }
  console.log(`  Total : ${money(total)}`);
  console.log(`  Wallet: ${money(balance)}${balance < total ? "  ** insufficient **" : ""}`);

  if (balance < total) {
    notify(
      "low-balance",
      "FoodPark: wallet balance too low",
      `Need ${money(total)} but the wallet has ${money(balance)}.`,
      { desktop: opts.notifyDesktop }
    );
    throw new FatalError(
      `Wallet balance ${money(balance)} is less than the order total ${money(total)}. ` +
        "Top up the wallet and run again. Nothing was ordered."
    );
  }

  notify(
    "item-found",
    `FoodPark: ${candidates.length} queue item(s) available`,
    candidates.map((c) => `${c.item.name} x${c.qty}`).join(", "),
    { desktop: opts.notifyDesktop }
  );

  if (opts.dryRun) {
    console.log("\nDry run: nothing was ordered.");
    return "dry";
  }

  const autoConfirm =
    opts.autoConfirm ||
    candidates.every((candidate) =>
      candidate.lineIds.every((lineId) => {
        const item = queue.items.find((entry) => entry.lineId === lineId);
        return Boolean(item?.autoConfirm);
      })
    );
  if (!autoConfirm) {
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

  // Serialize the actual attempt across every worker (CLI + Telegram).
  try {
    acquireLock();
  } catch (err) {
    console.log(`  Another worker is ordering right now: ${err.message}`);
    return "wait";
  }

  try {
    // Re-check the unresolved guard and cooldown after serializing on the
    // global order lock, then re-read the queue and revalidate the confirmed
    // items right before reserving an order number.
    let lockedState;
    try {
      lockedState = readOrderState();
    } catch (err) {
      throw new FatalError(
        `${err.message} Check orders/state.json before ordering again.`
      );
    }
    checkUnresolvedOrder(lockedState);
    if (!opts.force) {
      checkOrderGuard(
        lockedState?.lastOrder,
        ctx,
        session.regNo,
        opts.cooldownMinutes
      );
    }

    const fresh = readQueueFile(path);
    if (!fresh || fresh.status !== "running" || fresh.phase !== "checking") {
      return "wait";
    }
    if (Date.now() >= Date.parse(fresh.deadline)) return "wait";

    const confirmedLines = new Set(candidates.flatMap((c) => c.lineIds));
    const freshItems = fresh.items.filter((item) => confirmedLines.has(item.lineId));
    for (const candidate of candidates) {
      for (const [lineId, qty] of candidate.snapshotQty) {
        const item = fresh.items.find((entry) => entry.lineId === lineId);
        if (!item || item.status !== "pending" || item.qty !== qty) {
          console.log("  Queue changed; rechecking on the next round.");
          return "wait";
        }
      }
    }

    let latestMenu;
    try {
      latestMenu = await getMenu(session.internalId, ctx.session, ctx.odt);
    } catch (err) {
      if (isNonRetryable(err)) throw err;
      console.log(`  Menu revalidation failed: ${err.message}`);
      return "wait";
    }
    if (latestMenu.length === 0) return "wait";

    const freshResolved = freshItems.map((item) =>
      resolveQueueItem(latestMenu, item, {
        first: Boolean(item.first || opts.first),
      })
    );
    const freshChecks = buildQueueChecks(freshResolved, new Date().toISOString());
    const latestCandidates = groupQueueCandidates(freshResolved, freshChecks, {
      maxQty: opts.maxQty ?? Infinity,
    });
    if (
      latestCandidates.length !== candidates.length ||
      candidateKey(latestCandidates) !== candidateKey(candidates)
    ) {
      console.log("  Menu availability or price changed; rechecking on the next round.");
      return "wait";
    }

    total = round2(
      latestCandidates.reduce(
        (sum, candidate) => sum + candidate.item.price * candidate.qty,
        0
      )
    );
    const latestBalance = await getBalance(session.regNo);
    if (latestBalance === null || !Number.isFinite(latestBalance)) {
      throw new FatalError(
        "Wallet balance could not be rechecked. Refusing to reserve an order; nothing was ordered."
      );
    }
    if (latestBalance < total) {
      throw new FatalError(
        `Wallet balance ${money(latestBalance)} is less than the order total ${money(total)}. ` +
          "Top up and run again. Nothing was ordered."
      );
    }

    const committed = await updateQueueFile(path, async (current) => {
      if (
        !current ||
        current.status !== "running" ||
        current.phase !== "checking" ||
        current.cancelRequested ||
        Date.now() >= Date.parse(current.deadline)
      ) {
        return { ok: false };
      }
      for (const candidate of latestCandidates) {
        for (const [lineId, qty] of candidate.snapshotQty) {
          const item = current.items.find((entry) => entry.lineId === lineId);
          if (!item || item.status !== "pending" || item.qty !== qty) {
            return { ok: false };
          }
        }
      }
      for (const candidate of latestCandidates) {
        for (const lineId of candidate.lineIds) {
          const item = current.items.find((entry) => entry.lineId === lineId);
          item.status = "in_flight";
        }
      }
      current.phase = "ordering";
      current.currentOrderNumber = null;
      current.updatedAt = new Date().toISOString();
      return { ok: true, queue: current };
    });
    if (!committed.ok) return "wait";

    const orderItems = latestCandidates.map((candidate) => ({
      name: candidate.item.name,
      qty: candidate.qty,
      price: candidate.item.price,
    }));
    const summary = orderItems
      .map((item) => `${item.name} x${item.qty}`)
      .join(", ");
    const totalQty = orderItems.reduce((sum, item) => sum + item.qty, 0);

    let orderNumber = null;
    const attemptStartedAt = new Date().toISOString();
    try {
      orderNumber = await getOrderNumber(session.internalId);

      // Persist the unresolved marker BEFORE the insert can create an order.
      const unresolvedSaved = writeUnresolvedOrder({
        loginId: session.regNo,
        orderNumber,
        startedAt: attemptStartedAt,
        date: ctx.odt,
        sessionNo: String(ctx.session),
        session: SESSION_NAMES[ctx.session],
        item: summary,
        qty: totalQty,
        total,
        items: orderItems,
      });
      if (!unresolvedSaved) {
        throw new FatalError(
          "Could not save the unresolved-order marker; refusing to insert the order."
        );
      }

      await updateQueueFile(path, async (current) => {
        if (!current) return {};
        current.currentOrderNumber = orderNumber;
        current.updatedAt = new Date().toISOString();
        return { queue: current };
      });

      console.log(`Order number: ${orderNumber}`);
      console.log(`Inserting ${latestCandidates.length} item(s): ${summary}...`);
      await insertOrder(
        buildOrderPayload(
          latestCandidates.map((candidate) => ({
            item: candidate.item,
            qty: candidate.qty,
          })),
          ctx,
          session,
          orderNumber
        )
      );

      await updateQueueFile(path, async (current) => {
        if (!current) return {};
        current.phase = "paying";
        current.updatedAt = new Date().toISOString();
        return { queue: current };
      });

      console.log("Paying...");
      await payOrder(session, orderNumber, total);
    } catch (err) {
      if (!orderNumber) {
        await updateQueueFile(path, async (current) => {
          if (!current) return {};
          for (const item of current.items) {
            if (item.status === "in_flight") item.status = "pending";
          }
          current.phase = "checking";
          current.currentOrderNumber = null;
          current.lastNotice = "order_number_failed";
          current.updatedAt = new Date().toISOString();
          if (isNonRetryable(err)) {
            current.status = "failed";
            current.lastNotice = "order_number_failed_stopped";
          }
          return { queue: current };
        });
        if (isNonRetryable(err)) throw err;
        console.log(`  Could not reserve an order number: ${err.message}`);
        return "wait";
      }

      // From the moment an order number was reserved, never retry: record the
      // unresolved attempt and stop this queue.
      try {
        writeUnresolvedOrder({
          loginId: session.regNo,
          orderNumber,
          startedAt: attemptStartedAt,
          date: ctx.odt,
          sessionNo: String(ctx.session),
          session: SESSION_NAMES[ctx.session],
          item: summary,
          qty: totalQty,
          total,
          items: orderItems,
        });
      } catch (markerErr) {
        console.warn(
          `WARNING: could not update the unresolved-order marker: ${markerErr.message}`
        );
      }
      await updateQueueFile(path, async (current) => {
        if (!current) return {};
        current.status = "needs_attention";
        current.phase = "checking";
        current.currentOrderNumber = orderNumber;
        current.needsAttentionOrderNumber = orderNumber;
        current.lastNotice = "insert_or_payment_failed";
        current.updatedAt = new Date().toISOString();
        return { queue: current };
      });
      notify(
        "order-failed",
        "FoodPark: order needs attention",
        `Order ${orderNumber} may exist, but payment did not complete: ${err.message}`,
        { desktop: opts.notifyDesktop }
      );
      throw new FatalError(
        `Stopped after reserving order ${orderNumber}: ${err.message}\n` +
          "That order may already exist, so the bot will NOT retry. " +
          `Check ${SITE_URL}/history, then run node bot.js --clear-unresolved.`
      );
    }

    const paidAt = new Date().toISOString();
    const paidOrder = {
      loginId: session.regNo,
      orderNumber,
      paidAt,
      date: ctx.odt,
      sessionNo: String(ctx.session),
      session: SESSION_NAMES[ctx.session],
      item: summary,
      qty: totalQty,
      total,
      items: orderItems,
    };
    const stateSaved = writeOrderState(paidOrder, null);
    if (!stateSaved) {
      try {
        await updateQueueFile(path, async (current) => {
          if (!current) return {};
          current.status = "needs_attention";
          current.phase = "checking";
          current.lastNotice = "guard_state_failed";
          current.needsAttentionOrderNumber = orderNumber;
          current.updatedAt = new Date().toISOString();
          return { queue: current };
        });
      } catch {
        /* the paid-order state failure is already reported below */
      }
      throw new FatalError(
        `Order ${orderNumber} was paid, but the local order state could not be saved. ` +
          "Do NOT order again. Check History and orders/."
      );
    }

    try {
      await updateQueueFile(path, async (current) => {
        if (!current) return {};
        const paidLineIds = new Set(latestCandidates.flatMap((c) => c.lineIds));
        for (const item of current.items) {
          if (paidLineIds.has(item.lineId)) {
            item.status = "ordered";
            item.orderNumber = orderNumber;
            item.orderedAt = paidAt;
          }
        }
        current.payments.push({
          orderNumber,
          items: orderItems,
          total,
          paidAt,
        });
        current.phase = "checking";
        current.currentOrderNumber = null;
        current.lastNotice = null;
        current.lastNoticeAt = null;
        current.notifiedNotices = [];
        current.lastRoundAt = paidAt;
        const stillActive = current.items.some((item) =>
          ["pending", "in_flight", "needs_choice"].includes(item.status)
        );
        if (!stillActive) current.status = "completed";
        current.updatedAt = paidAt;
        return { queue: current };
      });
    } catch (err) {
      throw new FatalError(
        `Order ${orderNumber} was paid, but the queue could not be updated: ${err.message}. ` +
          "Check History and orders/queue state before ordering again."
      );
    }

    notify(
      "order-paid",
      `FoodPark: order ${orderNumber} paid`,
      `${summary} for ${money(total)}.`,
      { desktop: opts.notifyDesktop }
    );

    console.log("\nOrder placed and paid.");
    console.log(`  Order no  : ${orderNumber}`);
    console.log(`  Paid      : ${money(total)}`);

    await printOrderQr(orderNumber);
    return "ordered";
  } finally {
    releaseLock();
  }
}

async function runWorker(opts) {
  for (;;) {
    const roundStartedAt = Date.now();
    const { creds, ctx, path } = queueContext(opts.sessionOverride);
    let queue = readQueueFile(path);
    if (!queue) {
      console.log(`\n[${clock()}] No queue for ${SESSION_NAMES[ctx.session]} (${ctx.odt}).`);
      return "empty";
    }

    if (queue.status === "needs_attention") {
      let unresolved = null;
      try {
        unresolved = readOrderState()?.unresolvedOrder ?? null;
      } catch {
        /* state error is handled below */
      }
      throw new FatalError(
        unresolved
          ? `${unresolvedDetails(unresolved)} is unresolved. Check ${SITE_URL}/history, ` +
              "then run node bot.js --clear-unresolved."
          : "The queue needs attention from an interrupted order. Check History, then run node bot.js --clear-unresolved."
      );
    }

    if (queue.status !== "running") {
      console.log(`\n[${clock()}] Queue ${queue.queueId} is ${queue.status}.`);
      return queue.status;
    }

    if (Date.parse(queue.deadline) <= Date.now()) {
      await updateQueueFile(path, async (current) => {
        if (!current) return {};
        current.status = "expired";
        current.phase = "checking";
        current.cancelRequested = false;
        current.lastNotice = "deadline_reached";
        current.updatedAt = new Date().toISOString();
        return { queue: current };
      });
      console.log("\nQueue expired before all items were ordered. Pending items were not ordered.");
      return "expired";
    }

    if (queue.cancelRequested) {
      await updateQueueFile(path, async (current) => {
        if (!current) return {};
        current.status = "cancelled";
        current.phase = "checking";
        current.cancelRequested = false;
        current.lastNotice = "cancelled";
        current.updatedAt = new Date().toISOString();
        return { queue: current };
      });
      console.log("\nQueue cancelled. Pending items were not ordered.");
      return "cancelled";
    }

    if (queue.phase !== "checking") {
      const orderNumber = queue.currentOrderNumber;
      if (orderNumber) {
        writeUnresolvedOrder({
          loginId: queue.loginId || creds.loginId,
          orderNumber,
          startedAt: queue.updatedAt || new Date().toISOString(),
          date: ctx.odt,
          sessionNo: String(ctx.session),
          session: SESSION_NAMES[ctx.session],
          item: queue.items
            .filter((item) => item.status === "in_flight")
            .map((item) => `${item.query} x${item.qty}`)
            .join(", "),
          qty: queue.items
            .filter((item) => item.status === "in_flight")
            .reduce((sum, item) => sum + item.qty, 0),
          total: 0,
        });
      }
      await updateQueueFile(path, async (current) => {
        if (!current) return {};
        current.status = "needs_attention";
        current.phase = "checking";
        current.needsAttentionOrderNumber = orderNumber ?? null;
        current.lastNotice = "interrupted";
        current.updatedAt = new Date().toISOString();
        return { queue: current };
      });
      throw new FatalError(
        orderNumber
          ? `Order ${orderNumber} may exist but did not finish. Check ${SITE_URL}/history; the bot will NOT retry.`
          : "An order attempt was interrupted before an order number was recorded. Check History; the bot will NOT retry."
      );
    }

    const pending = pendingQueueItems(queue);
    if (pending.length === 0) {
      const waiting = needsChoiceQueueItems(queue);
      if (waiting.length) {
        console.log("\nItems are waiting for a choice:");
        console.log(formatQueue(queue));
        return "needs_choice";
      }
      await updateQueueFile(path, async (current) => {
        if (!current) return {};
        current.status = "completed";
        current.phase = "checking";
        current.updatedAt = new Date().toISOString();
        return { queue: current };
      });
      console.log(`\n[${clock()}] Queue ${queue.queueId} is complete.`);
      return "completed";
    }

    let session;
    try {
      session = await ensureSession(creds.loginId, creds.pin);
    } catch (err) {
      if (isNonRetryable(err)) throw new FatalError(`Login failed: ${err.message}`);
      console.log(`  Login unavailable: ${err.message}`);
      if (opts.once || opts.dryRun) return "waiting";
      await sleep(Math.max(0, opts.interval * 1000 - (Date.now() - roundStartedAt)));
      continue;
    }

    let outcome;
    try {
      outcome = await runQueueRound({
        creds,
        ctx,
        path,
        queue,
        session,
        opts,
      });
    } catch (err) {
      if (
        !opts.once &&
        !opts.dryRun &&
        !(err instanceof FatalError) &&
        !isNonRetryable(err)
      ) {
        console.log(`  Not ready: ${err.message}`);
        await sleep(Math.max(0, opts.interval * 1000 - (Date.now() - roundStartedAt)));
        continue;
      }
      throw err;
    }

    if (outcome === "wait" || outcome === "ordered") {
      if (opts.once || opts.dryRun) {
        if (outcome === "wait") {
          console.log("  No order was placed on this check.");
          return "waiting";
        }
        return outcome;
      }
      // After a payment, check whether anything remains before waiting.
      const latest = readQueueFile(path);
      if (!latest) return outcome;
      if (latest.status !== "running") return latest.status;
      const remaining = latest.items.some((item) =>
        ["pending", "in_flight", "needs_choice"].includes(item.status)
      );
      if (!remaining) return "completed";
      const waitMs = Math.max(0, opts.interval * 1000 - (Date.now() - roundStartedAt));
      console.log(
        `  Next queue check in ${Math.ceil(waitMs / 1000)}s. Press Ctrl+C to stop the worker.`
      );
      await sleep(waitMs);
      continue;
    }

    return outcome;
  }
}

async function handleClearUnresolved(opts) {
  const { creds, ctx, path } = queueContext(opts.sessionOverride);
  clearUnresolvedOrder();
  const queue = readQueueFile(path);
  const blockedByUnresolved =
    queue?.status === "blocked" && queue?.lastNotice === "unresolved_order";
  if (queue?.status === "needs_attention" || blockedByUnresolved) {
    await updateQueueFile(path, async (current) => {
      if (!current) return {};
      current.status = "running";
      current.phase = "checking";
      current.cancelRequested = false;
      current.lastNotice = null;
      current.lastNoticeAt = null;
      current.currentOrderNumber = null;
      current.needsAttentionOrderNumber = null;
      current.notifiedNotices = [];
      for (const item of current.items) {
        if (item.status === "in_flight") item.status = "pending";
      }
      current.updatedAt = new Date().toISOString();
      return { queue: current };
    });
    console.log(
      `Cleared the unresolved-order guard and requeued interrupted items for ${SESSION_NAMES[ctx.session]} (${ctx.odt}).`
    );
  } else {
    console.log("Cleared the unresolved-order guard. Nothing was ordered.");
  }
  console.log(
    "Only clear this guard after checking https://foodparkcc.pages.dev/history. " +
      "The telegram cursor and outbox were not changed."
  );
}

async function main() {
  if (values.help) {
    console.log(HELP);
    return;
  }

  // One-time cleanup of all previous local orders, sessions, and queues.
  performOneTimeReset();

  const statusMode = values.status;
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
  const lines = productExpression
    ? parseQueueRequest(productExpression, rawQty)
    : [];
  const sessionOverride = values.session || envValue("SESSION") || undefined;
  const autoConfirm = values.yes || /^(1|true|yes)$/i.test(envValue("AUTO_CONFIRM") ?? "");
  const notifyDesktop = values.notify || /^(1|true|yes)$/i.test(envValue("NOTIFY") ?? "");

  const rawMaxMinutes = Number(envValue("JOB_MAX_MINUTES") ?? 1440);
  const maxMinutes = Number.isFinite(rawMaxMinutes) && rawMaxMinutes >= 1 ? rawMaxMinutes : 1440;

  if (values["clear-unresolved"]) {
    await handleClearUnresolved({ sessionOverride });
    return;
  }

  if (values.list) {
    const { creds, ctx } = queueContext(sessionOverride);
    const session = await ensureSession(creds.loginId, creds.pin);
    const menu = await getMenu(session.internalId, ctx.session, ctx.odt);
    if (menu.length === 0) {
      console.log(
        `The ${SESSION_NAMES[ctx.session]} menu is empty (${SESSION_NAMES[ctx.session]} may not have started).`
      );
      return;
    }
    const count = printAvailableMenu(menu);
    if (count === 0) console.log("No items are currently in stock.");
    return;
  }

  if (statusMode) {
    await runStatus({
      sessionOverride,
      alternatives: lines,
      first: values.first,
      cooldownMinutes,
    });
    return;
  }

  if (values.add) {
    if (!lines.length) {
      throw new FatalError('Tell me what to add, e.g. node bot.js "Masala Dosa" --qty 1 --add.');
    }
    const { creds, ctx, path } = queueContext(sessionOverride);
    const existing = readQueueFile(path);
    const { queue, request } = await enqueueQueueRequest(
      ctx,
      creds.loginId,
      lines,
      {
        raw: productExpression,
        source: "cli-add",
        autoConfirm,
        first: values.first,
        maxMinutes,
        intervalSec: interval,
      }
    );
    const active = activeQueueItems(queue).length;
    console.log(
      `Added request ${request.seq} to the ${SESSION_NAMES[ctx.session]} queue (${ctx.odt}): ` +
        lines.map((line) => `${line.query} x${line.qty}`).join(", ")
    );
    console.log(
      existing?.status === "running"
        ? `The active worker will pick it up on its next ${interval}s check.`
        : `Run node bot.js --run to process the queue now.`
    );
    console.log(`Queue ${queue.queueId}: ${active} active item(s).`);
    return;
  }

  if (!lines.length) {
    const creds = getCredentials();
    const ctx = resolveContext(sessionOverride);
    const existing =
      creds.loginId && creds.pin
        ? readQueueFile(queuePathFor(ctx, creds.loginId))
        : null;
    if (!values.run && !values.once && !values["dry-run"]) {
      console.log(HELP);
      throw new FatalError(
        'Tell me what to order, e.g. node bot.js "Masala Dosa", or use --run to process the existing queue.'
      );
    }
    if (!existing) {
      throw new FatalError(
        `There is no queue for ${SESSION_NAMES[ctx.session]} (${ctx.odt}). Add an item first.`
      );
    }
  }

  if (lines.length) {
    const { creds, ctx, path } = queueContext(sessionOverride);
    const existing = readQueueFile(path);
    const shouldEnqueue = !values.run || Boolean(productExpression);
    if (shouldEnqueue) {
      const { queue } = await enqueueQueueRequest(ctx, creds.loginId, lines, {
        raw: productExpression,
        source: "cli",
        autoConfirm,
        first: values.first,
        maxMinutes,
        intervalSec: interval,
      });
      console.log(
        `Queued ${lines.map((line) => `${line.query} x${line.qty}`).join(", ")} ` +
          `for ${SESSION_NAMES[ctx.session]} (${ctx.odt}) in ${queue.queueId}.`
      );
      if (existing?.status === "running") {
        console.log("Appended to the active queue; existing items keep their order.");
      }
    }
  }

  const result = await runWorker({
    sessionOverride,
    interval,
    cooldownMinutes,
    autoConfirm,
    notifyDesktop,
    first: values.first,
    once: values.once,
    dryRun: values["dry-run"],
    force: values.force,
  });
  if (result === "aborted") {
    console.log("No order was placed.");
  }
}

export { decodePng, extractQrModules, renderQrTerminal };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`\nERROR: ${err.message}`);
    process.exitCode = 1;
  });
}
