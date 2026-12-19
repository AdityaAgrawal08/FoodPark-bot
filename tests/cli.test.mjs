import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const temp = mkdtempSync("/tmp/opencode/fp-cli-");
const ordersDir = join(temp, "orders");
const stateDir = join(temp, "state");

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

const calls = { inserted: [], payments: [], qr: 0, orders: 0 };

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
      return json(res, 200, [
        {
          meitid: "PID1",
          meitdes: "Item 1",
          dispname: "Item 1 description",
          skudes: "Test Stall",
          retrt: 40,
          StockQty: 5,
          skuid: "SKU1",
          tb: "TB1",
          odtdes: "MONDAY",
          type: "P",
        },
      ]);
    }
    if (url.pathname === "/api/getstudWBalinfo") {
      return json(res, 200, [{ bal: 500 }]);
    }
    if (url.pathname === "/api/GetOrderIdDetails") {
      calls.orders += 1;
      return json(res, 200, [{ OrderNo: `ORDCLI${calls.orders}` }]);
    }
    if (url.pathname === "/api/GetOutletListInsert") {
      calls.inserted.push(body);
      return json(res, 200, 1);
    }
    if (url.pathname === "/api/OnlineWPayment") {
      calls.payments.push(body);
      return json(res, 200, "1|paid");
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

async function runBot(args) {
  const child = spawn(
    process.execPath,
    ["bot.js", ...args],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        FOODPARK_API: apiBase,
        FOODPARK_STATE_DIR: stateDir,
        FOODPARK_ORDERS_DIR: ordersDir,
        LOGIN_ID: "test-login",
        PIN: "1234",
        WEBHOOK_URL: "",
        NOTIFY: "",
        AUTO_CONFIRM: "",
        INTERVAL: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    output += chunk.toString();
  });
  const exitCode = await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  return { exitCode, output };
}

try {
  const first = await runBot([
    "Item 1",
    "--qty",
    "2",
    "--yes",
    "--session",
    "2",
  ]);
  assert.equal(first.exitCode, 0, first.output);
  assert.equal(calls.inserted.length, 1, first.output);
  assert.equal(calls.payments.length, 1, first.output);
  assert.equal(calls.inserted[0].items.length, 1);
  assert.equal(calls.inserted[0].items[0].ides, "Item 1");
  assert.equal(calls.inserted[0].items[0].quantity, 2);
  assert.equal(calls.inserted[0].ItemTotal, "80.00");
  assert.equal(calls.payments[0].OrderAmount, "80.00");
  assert.equal(calls.qr, 1);

  const state = JSON.parse(readFileSync(join(ordersDir, "state.json"), "utf8"));
  assert.equal(state.lastOrder.orderNumber, "ORDCLI1");
  assert.equal(state.lastOrder.qty, 2);
  assert.equal(state.lastOrder.total, 80);
  assert.equal(state.unresolvedOrder, null);
  assert.ok(
    readdirSync(ordersDir).some((name) => name === "order-ORDCLI1-qr.png"),
    "CLI should still save the local QR PNG"
  );
  assert.equal(existsSync(join(stateDir, ".reset-v2.json")), true);
  const queueFiles = readdirSync(join(stateDir, "queues"));
  assert.equal(queueFiles.length, 1);
  const queue = JSON.parse(
    readFileSync(join(stateDir, "queues", queueFiles[0]), "utf8")
  );
  assert.equal(queue.status, "completed");
  assert.equal(queue.items[0].status, "ordered");
  assert.equal(queue.payments.length, 1);

  // Multiple orders in one session are allowed by default now.
  const second = await runBot([
    "Item 1",
    "--qty",
    "1",
    "--yes",
    "--session",
    "2",
  ]);
  assert.equal(second.exitCode, 0, second.output);
  assert.equal(calls.inserted.length, 2, second.output);
  assert.equal(calls.payments.length, 2, second.output);
  assert.equal(calls.inserted[1].items[0].quantity, 1);
  const state2 = JSON.parse(readFileSync(join(ordersDir, "state.json"), "utf8"));
  assert.equal(state2.lastOrder.orderNumber, "ORDCLI2");

  // The optional cooldown guard still blocks, and --force bypasses it.
  const cooldown = await runBot([
    "Item 1",
    "--qty",
    "1",
    "--yes",
    "--session",
    "2",
    "--cooldown",
    "60",
  ]);
  assert.equal(cooldown.exitCode, 1, cooldown.output);
  assert.match(cooldown.output, /Refusing to order/);
  assert.equal(calls.inserted.length, 2, "cooldown must block the order");

  console.log("cli tests passed");
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
