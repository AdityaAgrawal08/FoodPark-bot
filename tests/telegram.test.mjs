import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "123456:TEST_TOKEN_abc";
const CHAT_ID = 4242;
const OTHER_ID = 9999;

const temp = mkdtempSync("/tmp/opencode/fp-telegram-");
const stateDir = join(temp, "state");
const ordersDir = join(temp, "orders");
mkdirSync(stateDir, { recursive: true });
mkdirSync(ordersDir, { recursive: true });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(40);
  }
}

function bodyOf(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function json(res, status, value) {
  const data = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": data.length,
  });
  res.end(data);
}

const telegram = {
  updates: [],
  nextUpdateId: 1,
  sent: [],
  documents: [],
};

let orderSeq = 1;
const foodpark = {
  menu: [],
  inserted: [],
  payments: [],
  qrHits: 0,
  insertDelayMs: 0,
  paymentDelayMs: 0,
};

function menuItem(id, name, price, stock) {
  return {
    meitid: `PID${id}`,
    meitdes: name,
    dispname: `${name} description`,
    skudes: "Test Stall",
    retrt: price,
    StockQty: stock,
    skuid: `SKU${id}`,
    tb: "TB1",
    odtdes: "MONDAY",
    type: "P",
  };
}

function stageA() {
  foodpark.menu = [
    menuItem(1, "Item 1", 40, 5),
    menuItem(2, "Item 2", 40, 0),
    menuItem(3, "Item 3", 40, 5),
    menuItem(4, "Item 4", 40, 0),
    menuItem(5, "Item 5", 40, 0),
    menuItem(6, "Item 6", 40, 5),
  ];
}

function stageB() {
  foodpark.menu = [
    menuItem(1, "Item 1", 40, 5),
    menuItem(2, "Item 2", 40, 5),
    menuItem(3, "Item 3", 40, 5),
    menuItem(4, "Item 4", 40, 5),
    menuItem(5, "Item 5", 40, 5),
    menuItem(6, "Item 6", 40, 5),
  ];
}

function stageC() {
  foodpark.menu = [
    menuItem(1, "Item 1", 40, 5),
    menuItem(2, "Item 2", 40, 5),
    menuItem(3, "Item 3", 40, 5),
    menuItem(4, "Item 4", 40, 5),
    menuItem(5, "Item 5", 40, 0),
    menuItem(6, "Item 6", 40, 5),
  ];
}

function stageD() {
  foodpark.menu = [
    menuItem(10, "Item 1", 40, 5),
    menuItem(11, "Chicken Biryani with egg", 120, 5),
    menuItem(12, "Chicken 65", 90, 5),
  ];
}

function stageE() {
  foodpark.menu = [
    menuItem(10, "Item 1", 40, 5),
    menuItem(11, "Chicken Biryani with egg", 120, 5),
    menuItem(13, "Chicken Biryani with chicken", 140, 5),
    menuItem(12, "Chicken 65", 90, 5),
  ];
}

function pushUpdate(text, { from = CHAT_ID, chat = CHAT_ID, date = null, type = "private" } = {}) {
  const update = {
    update_id: telegram.nextUpdateId++,
    message: {
      message_id: telegram.nextUpdateId,
      date: date ?? Math.floor(Date.now() / 1000),
      chat: { id: chat, type },
      from: { id: from, is_bot: false },
      text,
    },
  };
  telegram.updates.push(update);
  return update.update_id;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const bodyText = await bodyOf(req);
    const body = bodyText ? JSON.parse(bodyText) : {};

    const telegramMatch = url.pathname.match(/^\/bot([^/]+)\/([A-Za-z]+)$/);
    if (telegramMatch) {
      assert.equal(telegramMatch[1], TOKEN);
      const method = telegramMatch[2];

      if (method === "getUpdates") {
        const offset = Number(body.offset ?? 0);
        telegram.updates = telegram.updates.filter((u) => u.update_id >= offset);
        if (telegram.updates.length === 0) await sleep(100);
        const batch = telegram.updates.splice(0, 10);
        return json(res, 200, { ok: true, result: batch });
      }

      if (method === "sendMessage") {
        telegram.sent.push({ text: String(body.text ?? ""), at: Date.now() });
        return json(res, 200, { ok: true, result: { message_id: telegram.sent.length } });
      }

      if (method === "sendDocument") {
        telegram.documents.push(body);
        return json(res, 200, { ok: true, result: { message_id: 1 } });
      }

      return json(res, 200, { ok: true, result: true });
    }

    if (url.pathname.startsWith("/bot")) {
      return json(res, 404, { ok: false, error_code: 404, description: "Not Found" });
    }

    if (url.pathname === "/api/GetOTPChecking") {
      return json(res, 200, [
        {
          OtpSts: "Success|x|x|x|x|Test User|INTERNAL-1",
          logid: "1",
        },
      ]);
    }

    if (url.pathname === "/api/GetOptionMenuItems") {
      return json(res, 200, foodpark.menu);
    }

    if (url.pathname === "/api/getstudWBalinfo") {
      return json(res, 200, [{ bal: 1000 }]);
    }

    if (url.pathname === "/api/GetOrderIdDetails") {
      return json(res, 200, [{ OrderNo: `ORD${orderSeq++}` }]);
    }

    if (url.pathname === "/api/GetOutletListInsert") {
      if (foodpark.insertDelayMs) await sleep(foodpark.insertDelayMs);
      foodpark.inserted.push({
        orderNumber: body.OrderNumber,
        items: body.items,
        total: Number(body.ItemTotal),
      });
      return json(res, 200, 1);
    }

    if (url.pathname === "/api/OnlineWPayment") {
      foodpark.payments.push(body);
      if (foodpark.paymentDelayMs) await sleep(foodpark.paymentDelayMs);
      return json(res, 200, "1|paid");
    }

    if (url.pathname === "/api/orderQR") {
      foodpark.qrHits += 1;
      return json(res, 200, "not-used");
    }

    return json(res, 404, { error: "not found" });
  } catch (err) {
    try {
      json(res, 500, { error: err.message });
    } catch {
      /* connection closed */
    }
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const apiBase = `http://127.0.0.1:${port}`;

const childEnv = {
  ...process.env,
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_CHAT_ID: String(CHAT_ID),
  TELEGRAM_ALLOWED_USER_IDS: String(CHAT_ID),
  TELEGRAM_API_BASE: apiBase,
  FOODPARK_API: apiBase,
  FOODPARK_STATE_DIR: stateDir,
  FOODPARK_ORDERS_DIR: ordersDir,
  LOGIN_ID: "test-login",
  PIN: "1234",
  INTERVAL: "1",
  MAX_ITEMS: "8",
  MAX_QTY: "10",
  MAX_PENDING_QTY: "20",
  MAX_TOTAL: "500",
  JOB_MAX_MINUTES: "5",
  COOLDOWN_MINUTES: "0",
};

let daemon = null;
let daemonLogs = "";

function startDaemon() {
  daemonLogs = "";
  daemon = spawn(process.execPath, ["foodpark-telegram.js"], {
    cwd: ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  daemon.stdout.on("data", (chunk) => {
    daemonLogs += chunk.toString();
  });
  daemon.stderr.on("data", (chunk) => {
    daemonLogs += chunk.toString();
  });
  return daemon;
}

async function stopDaemon(signal = "SIGTERM") {
  if (!daemon || daemon.exitCode !== null) return;
  const child = daemon;
  child.kill(signal);
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  daemon = null;
}

function sentText() {
  return telegram.sent.map((entry) => entry.text).join("\n---\n");
}

function readCurrentQueue() {
  const queueDir = join(stateDir, "queues");
  const files = readdirSync(queueDir).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1, `expected one queue file, got ${files.join(", ")}`);
  return {
    path: join(queueDir, files[0]),
    queue: JSON.parse(readFileSync(join(queueDir, files[0]), "utf8")),
  };
}

async function waitForText(text, timeoutMs = 10_000) {
  return waitFor(
    () => telegram.sent.some((entry) => entry.text.includes(text)),
    `Telegram text ${JSON.stringify(text)}`,
    timeoutMs
  );
}

async function waitForMessageCount(baseline, timeoutMs = 10_000) {
  return waitFor(
    () => telegram.sent.length > baseline,
    "a new Telegram message",
    timeoutMs
  );
}

async function main() {
  stageA();
  startDaemon();
  await sleep(400);

  const order1Start = telegram.sent.length;
  foodpark.insertDelayMs = 700;
  pushUpdate("/order Item 1 1, Item 2 2, Item 3 1");

  await waitFor(() => foodpark.inserted.length === 1, "first insert");
  pushUpdate("/order Item 4 1");
  await waitForText("Added: Item 4 x1");

  await waitForText("Paid order ORD1");
  const first = foodpark.inserted[0];
  assert.equal(first.orderNumber, "ORD1");
  assert.deepEqual(
    first.items.map((item) => [item.ides, item.quantity]),
    [
      ["Item 1", 1],
      ["Item 3", 1],
    ]
  );
  assert.ok(Math.abs(first.total - 80) < 0.001, `unexpected first total ${first.total}`);
  assert.ok(telegram.sent.length > order1Start);

  await waitFor(() => sentText().includes("Pending:"), "pending confirmation");
  stageB();
  foodpark.insertDelayMs = 0;

  await waitFor(() => foodpark.inserted.length === 2, "second insert");
  const second = foodpark.inserted[1];
  assert.deepEqual(
    second.items.map((item) => [item.ides, item.quantity]),
    [
      ["Item 2", 2],
      ["Item 4", 1],
    ]
  );
  assert.ok(Math.abs(second.total - 120) < 0.001, `unexpected second total ${second.total}`);
  await waitForText("Job complete; all items were ordered.");

  assert.equal(foodpark.payments.length, 2, "expected exactly two payments");
  assert.equal(telegram.documents.length, 0, "daemon must not send documents");
  assert.equal(foodpark.qrHits, 0, "daemon must not fetch the order QR");
  assert.equal(
    readdirSync(ordersDir).filter((name) => /\.(png|7z|zip)$/i.test(name)).length,
    0,
    "daemon must not create QR/archive files"
  );

  // /status while idle must not order or mutate a job.
  const insertsBeforeStatus = foodpark.inserted.length;
  const paymentsBeforeStatus = foodpark.payments.length;
  const statusStart = telegram.sent.length;
  pushUpdate("/status");
  await waitForText("No active job.");
  await sleep(300);
  assert.equal(foodpark.inserted.length, insertsBeforeStatus);
  assert.equal(foodpark.payments.length, paymentsBeforeStatus);
  assert.ok(telegram.sent.length > statusStart);

  // /cancel while waiting for stock.
  rmSync(join(ordersDir, "state.json"), { force: true });
  stageC();
  const insertsBeforeCancel = foodpark.inserted.length;
  pushUpdate("/order Item 5 1");
  await waitForText("Started job");
  await sleep(1200);
  pushUpdate("/cancel");
  await waitForText("Job cancelled.");
  assert.equal(foodpark.inserted.length, insertsBeforeCancel, "cancel must not order");

  // A cancelled job must be labelled as the last job, not as active pending work.
  foodpark.menu = 0;
  const cancelledStatusStart = telegram.sent.length;
  pushUpdate("/status");
  await waitFor(
    () =>
      telegram.sent
        .slice(cancelledStatusStart)
        .some(
          (entry) =>
            entry.text.includes("Last job") &&
            entry.text.includes("Not ordered:") &&
            entry.text.includes("Item 5 x1") &&
            entry.text.includes("Menu: not published yet")
        ),
    "cancelled status report"
  );
  const cancelledStatus = telegram.sent
    .slice(cancelledStatusStart)
    .map((entry) => entry.text)
    .join("\n");
  assert.ok(!cancelledStatus.includes("Status check failed"), cancelledStatus);
  assert.ok(!cancelledStatus.includes("cancelled (checking)"), cancelledStatus);
  assert.ok(!cancelledStatus.includes("Pending:"), cancelledStatus);
  assert.equal(foodpark.inserted.length, insertsBeforeCancel, "status must not order");
  stageB();

  // /list is read-only and shows prices/stock for the current session.
  const insertsBeforeList = foodpark.inserted.length;
  const listStart = telegram.sent.length;
  pushUpdate("/list");
  await waitFor(
    () =>
      telegram.sent
        .slice(listStart)
        .some(
          (entry) =>
            entry.text.includes("menu ·") &&
            entry.text.includes("Available:") &&
            entry.text.includes("Item 1") &&
            entry.text.includes("₹40.00")
        ),
    "menu list"
  );
  assert.equal(foodpark.inserted.length, insertsBeforeList, "/list must not order");
  assert.equal(foodpark.payments.length, 2, "/list must not pay");

  // A unique loose match orders automatically, without a choice prompt.
  rmSync(join(ordersDir, "state.json"), { force: true });
  stageD();
  const insertsBeforeSemantic = foodpark.inserted.length;
  const semanticStart = telegram.sent.length;
  pushUpdate("/order Chicken Biryani 1");
  await waitFor(
    () => foodpark.inserted.length === insertsBeforeSemantic + 1,
    "semantic match order"
  );
  const semanticOrder = foodpark.inserted[insertsBeforeSemantic];
  assert.deepEqual(
    semanticOrder.items.map((item) => [item.ides, item.quantity]),
    [["Chicken Biryani with egg", 1]]
  );
  assert.ok(
    !telegram.sent
      .slice(semanticStart)
      .some((entry) =>
        entry.text.includes('"Chicken Biryani" matches')
      ),
    "a unique match must not ask for a choice"
  );
  await waitFor(
    () =>
      telegram.sent
        .slice(semanticStart)
        .some((entry) =>
          entry.text.includes("Job complete; all items were ordered.")
        ),
    "semantic job completion"
  );

  // One available item can be paid while another waits for a choice.
  rmSync(join(ordersDir, "state.json"), { force: true });
  stageE();
  const insertsBeforeChoice = foodpark.inserted.length;
  const choiceStart = telegram.sent.length;
  pushUpdate("/order Item 1 1, Chicken Biryani 1");
  await waitFor(
    () => foodpark.inserted.length === insertsBeforeChoice + 1,
    "available part before choice"
  );
  const availableOrder = foodpark.inserted[insertsBeforeChoice];
  assert.deepEqual(
    availableOrder.items.map((item) => [item.ides, item.quantity]),
    [["Item 1", 1]]
  );
  await waitFor(
    () =>
      telegram.sent
        .slice(choiceStart)
        .some(
          (entry) =>
            entry.text.includes('"Chicken Biryani" matches 2 item(s)') &&
            entry.text.includes("Chicken Biryani with chicken") &&
            entry.text.includes("Chicken Biryani with egg") &&
            entry.text.includes("Reply /choose <number>")
        ),
    "choice prompt"
  );
  await waitFor(
    () =>
      telegram.sent
        .slice(choiceStart)
        .some((entry) => entry.text.includes("Waiting for a choice:")),
    "job waiting for a choice after partial payment"
  );

  const choiceLineId = await waitFor(() => {
    const { queue } = readCurrentQueue();
    const item = queue.items.find(
      (entry) =>
        entry.query === "Chicken Biryani" && entry.status === "needs_choice"
    );
    return item?.lineId ?? null;
  }, "Chicken Biryani line id in queue");

  const statusChoiceStart = telegram.sent.length;
  pushUpdate("/status");
  await waitFor(
    () =>
      telegram.sent
        .slice(statusChoiceStart)
        .some(
          (entry) =>
            entry.text.includes("Needs choice:") &&
            entry.text.includes(`[line ${choiceLineId}]`) &&
            entry.text.includes(`Use /choose ${choiceLineId} <number>`)
        ),
    "status choice details"
  );

  const insertsBeforeInvalidChoice = foodpark.inserted.length;
  pushUpdate("/choose 9");
  await waitForText("Invalid choice. Use a number from 1 to 2.");
  await sleep(300);
  assert.equal(
    foodpark.inserted.length,
    insertsBeforeInvalidChoice,
    "invalid choice must not order"
  );

  const insertedThroughChoice = foodpark.inserted.length;
  pushUpdate(`/choose ${choiceLineId} 1`);
  await waitFor(
    () => foodpark.inserted.length === insertedThroughChoice + 1,
    "chosen item order"
  );
  const chosenOrder = foodpark.inserted[insertedThroughChoice];
  assert.deepEqual(
    chosenOrder.items.map((item) => [item.ides, item.quantity]),
    [["Chicken Biryani with chicken", 1]]
  );
  await waitForText(
    'Selected "Chicken Biryani with chicken" for "Chicken Biryani" x1.'
  );
  await waitFor(
    () =>
      telegram.sent
        .slice(choiceStart)
        .some((entry) =>
          entry.text.includes("Job complete; all items were ordered.")
        ),
    "chosen job completion"
  );

  // Unauthorized user: no reply and no action.
  const insertsAfterChoiceTests = foodpark.inserted.length;
  const sentBeforeUnauthorized = telegram.sent.length;
  pushUpdate("/order Item 1 5", { from: OTHER_ID, chat: OTHER_ID });
  await sleep(600);
  assert.equal(telegram.sent.length, sentBeforeUnauthorized);
  assert.equal(foodpark.inserted.length, insertsAfterChoiceTests);

  // Stale /order is rejected before it can start a job.
  pushUpdate("/order Item 1 1", { date: Math.floor(Date.now() / 1000) - 3600 });
  await waitForText("Ignored an old /order command.");
  assert.equal(foodpark.inserted.length, insertsAfterChoiceTests);

  // Crash recovery: a persisted paying phase must never be retried.
  await stopDaemon();
  const insertsBeforeRecovery = foodpark.inserted.length;

  const now = new Date();
  const { path: recoveryQueuePath, queue: existingQueue } = readCurrentQueue();
  const nextLineId =
    existingQueue.items.reduce((max, item) => Math.max(max, item.lineId), 0) + 1;
  const recoveryQueue = {
    ...existingQueue,
    status: "running",
    phase: "paying",
    updatedAt: now.toISOString(),
    deadline: new Date(now.getTime() + 5 * 60_000).toISOString(),
    intervalSec: 1,
    requests: [],
    items: [
      {
        lineId: nextLineId,
        requestId: "recovery-request",
        requestSeq: 1,
        itemSeq: 1,
        query: "Item 6",
        key: "item 6",
        qty: 1,
        status: "in_flight",
        first: false,
        autoConfirm: true,
        lastCheck: null,
      },
    ],
    payments: [],
    lastNotice: null,
    lastNoticeAt: null,
    notifiedNotices: [],
    lastRoundAt: null,
    cancelRequested: false,
    currentOrderNumber: "ORDRECOVER",
    needsAttentionOrderNumber: null,
  };
  writeFileSync(
    recoveryQueuePath,
    `${JSON.stringify(recoveryQueue, null, 2)}\n`
  );
  assert.equal(existsSync(join(stateDir, "job.json")), false);

  startDaemon();
  await waitForText("Order ORDRECOVER may exist but did not finish.");
  await sleep(1200);
  assert.equal(foodpark.inserted.length, insertsBeforeRecovery, "recovery must not insert");

  const statusBaseline = telegram.sent.length;
  pushUpdate("/status");
  await waitFor(
    () =>
      telegram.sent
        .slice(statusBaseline)
        .some(
          (entry) =>
            entry.text.includes("Unresolved:") &&
            entry.text.includes("Item 6 x1") &&
            entry.text.includes("ORDRECOVER")
        ),
    "recovery status to show the unresolved item"
  );
  assert.equal(foodpark.inserted.length, insertsBeforeRecovery, "status must not insert");

  pushUpdate("/order Item 6 1");
  await waitForText("previous job needs attention");
  await sleep(500);
  assert.equal(foodpark.inserted.length, insertsBeforeRecovery, "needs_attention must block");

  await stopDaemon();
  console.log("telegram end-to-end tests passed");
}

try {
  await main();
} catch (err) {
  console.error(err);
  console.error("\n--- daemon logs ---\n" + daemonLogs);
  process.exitCode = 1;
} finally {
  await stopDaemon("SIGKILL");
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
