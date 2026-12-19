import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const temp = mkdtempSync("/tmp/opencode/fp-queue-cli-");

function json(res, status, value) {
  const data = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": data.length,
  });
  res.end(data);
}

function bodyOf(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function menuItem(name, price, stock, id) {
  return {
    meitid: `PID-${id}`,
    meitdes: name,
    dispname: `${name} description`,
    skudes: "Test Stall",
    retrt: price,
    StockQty: stock,
    skuid: `SKU-${id}`,
    tb: `TB-${id}`,
    odtdes: "MONDAY",
    type: "P",
  };
}

let menuProvider = () => [];
let balanceProvider = () => 1000;
let paymentProvider = () => "1|paid";
let calls;

function resetCalls() {
  calls = { menu: 0, orders: 0, inserted: [], payments: [], qr: 0 };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const bodyText = await bodyOf(req);
    const body = bodyText ? JSON.parse(bodyText) : {};

    if (url.pathname === "/api/GetOTPChecking") {
      return json(res, 200, [
        { OtpSts: "Success|x|x|x|x|Test User|INTERNAL-1", logid: "1" },
      ]);
    }
    if (url.pathname === "/api/GetOptionMenuItems") {
      calls.menu += 1;
      return json(res, 200, menuProvider(calls.menu));
    }
    if (url.pathname === "/api/getstudWBalinfo") {
      return json(res, 200, [{ bal: balanceProvider() }]);
    }
    if (url.pathname === "/api/GetOrderIdDetails") {
      calls.orders += 1;
      return json(res, 200, [{ OrderNo: `ORD-QUEUE-${calls.orders}` }]);
    }
    if (url.pathname === "/api/GetOutletListInsert") {
      calls.inserted.push(body);
      return json(res, 200, 1);
    }
    if (url.pathname === "/api/OnlineWPayment") {
      calls.payments.push(body);
      return json(res, 200, paymentProvider(body));
    }
    if (url.pathname === "/api/orderQR") {
      calls.qr += 1;
      const png = Buffer.alloc(120);
      png.writeUInt32BE(0x89504e47, 0);
      return json(res, 200, png.toString("base64"));
    }
    return json(res, 404, { error: "not found" });
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const apiBase = `http://127.0.0.1:${server.address().port}`;

function makeDirs() {
  const root = mkdtempSync(join(temp, "run-"));
  const stateDir = join(root, "state");
  const ordersDir = join(root, "orders");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(ordersDir, { recursive: true });
  return { root, stateDir, ordersDir };
}

function childEnv(dirs, extra = {}) {
  return {
    ...process.env,
    FOODPARK_API: apiBase,
    FOODPARK_STATE_DIR: dirs.stateDir,
    FOODPARK_ORDERS_DIR: dirs.ordersDir,
    LOGIN_ID: "test-login",
    PIN: "1234",
    WEBHOOK_URL: "",
    NOTIFY: "",
    AUTO_CONFIRM: "",
    INTERVAL: "1",
    ...extra,
  };
}

function spawnCli(args, dirs, extraEnv = {}) {
  const child = spawn(process.execPath, ["bot.js", ...args], {
    cwd: ROOT,
    env: childEnv(dirs, extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    output += chunk.toString();
  });
  const exit = new Promise((resolve) => {
    child.on("exit", (code) => resolve(code));
  });
  return {
    child,
    getOutput: () => output,
    exit,
  };
}

async function runCli(
  args,
  {
    menu,
    dirs = makeDirs(),
    env = {},
    timeoutMs = 10_000,
    resetCounters = true,
    balance,
    payment,
  } = {}
) {
  if (resetCounters) resetCalls();
  if (menu !== undefined) {
    menuProvider = typeof menu === "function" ? menu : () => menu ?? [];
  }
  if (balance !== undefined) balanceProvider = () => balance;
  if (payment !== undefined) paymentProvider = () => payment;
  const run = spawnCli(args, dirs, env);
  const timer = setTimeout(() => run.child.kill("SIGKILL"), timeoutMs);
  const exitCode = await run.exit;
  clearTimeout(timer);
  return { exitCode, output: run.getOutput(), calls, dirs };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(50);
  }
}

try {
  // "|" is an ordered batch: every available item is inserted in that order
  // in one payment, using one snapshot and one pre-reservation recheck.
  {
    const result = await runCli(
      ["Item A | Item B | Item C", "--qty", "2,3,4", "--yes", "--session", "2"],
      {
        menu: () => [
          menuItem("Item A", 10, 5, "A"),
          menuItem("Item B", 20, 5, "B"),
          menuItem("Item C", 30, 5, "C"),
        ],
      }
    );
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.calls.orders, 1, result.output);
    assert.equal(result.calls.inserted.length, 1, result.output);
    assert.deepEqual(
      result.calls.inserted[0].items.map((item) => [item.ides, item.quantity]),
      [
        ["Item A", 2],
        ["Item B", 3],
        ["Item C", 4],
      ]
    );
    assert.equal(result.calls.inserted[0].ItemTotal, "200.00");
    assert.equal(result.calls.payments.length, 1);
    assert.equal(result.calls.qr, 1);
    assert.equal(result.calls.menu, 2, "one snapshot plus pre-reservation recheck");
    const queueFiles = readFileSync(
      join(result.dirs.stateDir, ".reset-v2.json"),
      "utf8"
    );
    assert.match(queueFiles, /"version"\s*:\s*2/);
  }

  // Out-of-stock items stay pending while available items are ordered; the
  // worker retries on the next interval and orders the rest later.
  {
    const result = await runCli(
      ["Item A | Item B", "--qty", "2,1", "--yes", "--session", "2"],
      {
        menu: (call) =>
          call <= 2
            ? [menuItem("Item A", 10, 1, "A"), menuItem("Item B", 20, 5, "B")]
            : [menuItem("Item A", 10, 5, "A"), menuItem("Item B", 20, 5, "B")],
        env: { INTERVAL: "1" },
      }
    );
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.calls.inserted.length, 2, result.output);
    assert.deepEqual(
      result.calls.inserted[0].items.map((item) => [item.ides, item.quantity]),
      [["Item B", 1]]
    );
    assert.deepEqual(
      result.calls.inserted[1].items.map((item) => [item.ides, item.quantity]),
      [["Item A", 2]]
    );
    assert.equal(result.calls.payments.length, 2);
    assert.match(result.output, /Waiting: Item A x2/);
  }

  // --add appends to a queue while another worker is actively waiting, and
  // the next round orders both items together in queue order.
  {
    const dirs = makeDirs();
    resetCalls();
    let available = false;
    menuProvider = () => [
      menuItem("Item A", 10, available ? 5 : 0, "A"),
      menuItem("Item B", 20, 5, "B"),
    ];
    balanceProvider = () => 1000;
    paymentProvider = () => "1|paid";

    const worker = spawnCli(
      ["Item A", "--qty", "1", "--yes", "--session", "2"],
      dirs,
      { INTERVAL: "1" }
    );
    await waitFor(
      () => worker.getOutput().includes("Waiting: Item A x1"),
      "worker waiting for Item A"
    );
    assert.equal(calls.inserted.length, 0);

    const add = await runCli(
      ["Item B", "--qty", "2", "--add", "--session", "2"],
      { dirs }
    );
    assert.equal(add.exitCode, 0, add.output);
    assert.match(add.output, /Added request/);
    assert.match(add.output, /Item B x2/);
    assert.equal(calls.inserted.length, 0, "--add must not order by itself");

    available = true;
    const workerExit = await Promise.race([
      worker.exit,
      sleep(8000).then(() => "timeout"),
    ]);
    if (workerExit === "timeout") worker.child.kill("SIGKILL");
    assert.equal(workerExit, 0, worker.getOutput());
    assert.equal(calls.inserted.length, 1, worker.getOutput());
    assert.deepEqual(
      calls.inserted[0].items.map((item) => [item.ides, item.quantity]),
      [
        ["Item A", 1],
        ["Item B", 2],
      ]
    );
    assert.equal(calls.payments.length, 1);
  }

  // Ambiguity stops safely without ordering, and --first picks the first match.
  {
    const result = await runCli(
      ["Dosa | Idli", "--qty", "1,1", "--yes", "--once", "--session", "2"],
      {
        menu: () => [
          menuItem("Dosa Special", 10, 5, "DS"),
          menuItem("Dosa Deluxe", 12, 5, "DD"),
          menuItem("Idli", 8, 5, "I"),
        ],
      }
    );
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.calls.orders, 0);
    assert.equal(result.calls.inserted.length, 0);
    assert.match(result.output, /Multiple items match "Dosa"/);
    assert.match(result.output, /--first/);

    const first = await runCli(
      ["Dosa | Idli", "--qty", "1,1", "--yes", "--once", "--session", "2", "--first"],
      {
        menu: () => [
          menuItem("Dosa Special", 10, 5, "DS"),
          menuItem("Dosa Deluxe", 12, 5, "DD"),
          menuItem("Idli", 8, 5, "I"),
        ],
      }
    );
    assert.equal(first.exitCode, 0, first.output);
    assert.equal(first.calls.inserted.length, 1);
    assert.deepEqual(
      first.calls.inserted[0].items.map((item) => [item.ides, item.quantity]),
      [
        ["Dosa Deluxe", 1],
        ["Idli", 1],
      ]
    );
  }

  // Payment failure after reserving an order number leaves an unresolved
  // guard; --force cannot bypass it and --clear-unresolved is required.
  {
    const dirs = makeDirs();
    resetCalls();
    menuProvider = () => [
      menuItem("Item A", 10, 5, "A"),
      menuItem("Item B", 20, 5, "B"),
      menuItem("Item C", 30, 5, "C"),
    ];
    balanceProvider = () => 1000;
    paymentProvider = () => "9|NO STOCK";

    const failed = spawnCli(
      ["Item A | Item B", "--qty", "1,1", "--yes", "--session", "2"],
      dirs
    );
    const failedCode = await failed.exit;
    assert.equal(failedCode, 1, failed.getOutput());
    assert.equal(calls.orders, 1);
    assert.equal(calls.inserted.length, 1);
    assert.equal(calls.payments.length, 1);
    assert.match(failed.getOutput(), /will NOT retry/);

    const state = JSON.parse(readFileSync(join(dirs.ordersDir, "state.json"), "utf8"));
    assert.equal(state.unresolvedOrder.orderNumber, "ORD-QUEUE-1");
    assert.equal(state.lastOrder, null);

    // Another session's queue must still be blocked by the unresolved guard,
    // even with --force.
    const blocked = await runCli(
      ["Item C", "--qty", "1", "--yes", "--force", "--once", "--session", "3"],
      {
        dirs,
        menu: () => [menuItem("Item C", 30, 5, "C")],
        resetCounters: false,
        balance: 1000,
      }
    );
    assert.equal(blocked.exitCode, 1, blocked.output);
    assert.match(blocked.output, /unresolved/);
    assert.match(blocked.output, /--clear-unresolved/);
    assert.equal(calls.inserted.length, 1, "unresolved guard must block new orders");
    assert.equal(calls.payments.length, 1);

    const clear = await runCli(
      ["--clear-unresolved", "--session", "2"],
      { dirs, resetCounters: false }
    );
    assert.equal(clear.exitCode, 0, clear.output);
    assert.match(clear.output, /Cleared the unresolved-order guard/);

    paymentProvider = () => "1|paid";
    const recovered = await runCli(
      ["Item C", "--qty", "1", "--yes", "--session", "2"],
      {
        dirs,
        menu: () => [
          menuItem("Item A", 10, 5, "A"),
          menuItem("Item B", 20, 5, "B"),
          menuItem("Item C", 30, 5, "C"),
        ],
        resetCounters: false,
        balance: 1000,
      }
    );
    assert.equal(recovered.exitCode, 0, recovered.output);
    assert.equal(calls.inserted.length, 2, recovered.output);
    assert.deepEqual(
      calls.inserted[1].items.map((item) => [item.ides, item.quantity]),
      [
        ["Item A", 1],
        ["Item B", 1],
        ["Item C", 1],
      ]
    );
    const finalState = JSON.parse(
      readFileSync(join(dirs.ordersDir, "state.json"), "utf8")
    );
    assert.equal(finalState.unresolvedOrder, null);
    assert.equal(finalState.lastOrder.orderNumber, "ORD-QUEUE-2");
  }

  // Wallet unavailable fails closed before reserving an order number.
  {
    resetCalls();
    menuProvider = () => [menuItem("Item A", 10, 5, "A")];
    balanceProvider = () => null;
    paymentProvider = () => "1|paid";
    const dirs = makeDirs();
    const run = spawnCli(
      ["Item A", "--qty", "1", "--yes", "--once", "--session", "2"],
      dirs
    );
    const code = await run.exit;
    assert.equal(code, 1, run.getOutput());
    assert.match(run.getOutput(), /Wallet balance could not be checked/);
    assert.equal(calls.orders, 0);
    assert.equal(calls.inserted.length, 0);
    assert.equal(calls.payments.length, 0);
  }

  // --list still shows only in-stock item names and quantities, sorted by
  // stock ascending, without descriptions, prices, or stall tags.
  {
    const result = await runCli(["--list"], {
      menu: () => [
        { ...menuItem("Item A", 10, 2, "A"), skudes: "DESIR" },
        { ...menuItem("Item B", 20, 7, "B"), skudes: "TAWAZ" },
        { ...menuItem("Item C", 30, 0, "C"), skudes: "DESIR" },
        { ...menuItem("Item D", 40, 5, "D"), skudes: "GO GRILL" },
      ],
    });
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.calls.orders, 0);
    assert.equal(result.calls.inserted.length, 0);
    assert.equal(result.calls.payments.length, 0);

    const outputLines = result.output.split("\n");
    const bLine = outputLines.find((line) => line.includes("Item B"));
    const dLine = outputLines.find((line) => line.includes("Item D"));
    const aLine = outputLines.find((line) => line.includes("Item A"));
    assert.ok(bLine && dLine && aLine, result.output);
    assert.ok(result.output.indexOf(aLine) < result.output.indexOf(dLine), result.output);
    assert.ok(result.output.indexOf(dLine) < result.output.indexOf(bLine), result.output);
    assert.equal(aLine.trim(), "1. Item A (2 left)");
    assert.equal(dLine.trim(), "2. Item D (5 left)");
    assert.equal(bLine.trim(), "3. Item B (7 left)");
    assert.doesNotMatch(result.output, /Item C/);
    assert.doesNotMatch(result.output, /description/);
    assert.doesNotMatch(result.output, /₹/);
    assert.doesNotMatch(result.output, /\[(DESIR|TAWAZ|GO GRILL)\]/);
  }

  // The first run after the upgrade deletes previous orders, queues, and
  // legacy job state, while preserving the Telegram cursor.
  {
    const dirs = makeDirs();
    mkdirSync(join(dirs.ordersDir, "nested"), { recursive: true });
    mkdirSync(join(dirs.stateDir, "queues"), { recursive: true });
    writeFileSync(join(dirs.ordersDir, "state.json"), '{"lastOrder":{"orderNumber":"OLD"}}\n');
    writeFileSync(join(dirs.ordersDir, "order-OLD-qr.png"), "png");
    writeFileSync(join(dirs.ordersDir, "nested", "x"), "x");
    writeFileSync(join(dirs.stateDir, "queues", "old.json"), '{"old":true}\n');
    writeFileSync(join(dirs.stateDir, "job.json"), '{"jobId":"old"}\n');
    writeFileSync(join(dirs.stateDir, "telegram.json"), '{"lastUpdateId":7}\n');

    const result = await runCli(["--list"], {
      dirs,
      menu: () => [menuItem("Item A", 10, 5, "A")],
    });
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(existsSync(join(dirs.ordersDir, "state.json")), false);
    assert.equal(existsSync(join(dirs.ordersDir, "order-OLD-qr.png")), false);
    assert.equal(existsSync(join(dirs.ordersDir, "nested")), false);
    assert.equal(existsSync(join(dirs.stateDir, "queues")), false);
    assert.equal(existsSync(join(dirs.stateDir, "job.json")), false);
    assert.equal(existsSync(join(dirs.stateDir, ".reset-v2.json")), true);
    assert.deepEqual(
      JSON.parse(readFileSync(join(dirs.stateDir, "telegram.json"), "utf8")),
      { lastUpdateId: 7 }
    );
  }

  console.log("queue cli tests passed");
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
