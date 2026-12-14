import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const temp = mkdtempSync("/tmp/opencode/fp-cli-");
const ordersDir = join(temp, "orders");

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

const calls = { inserted: [], payments: [], qr: 0 };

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
      return json(res, 200, [{ OrderNo: "ORDCLI" }]);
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

try {
  const childEnv = {
    ...process.env,
    FOODPARK_API: apiBase,
    FOODPARK_ORDERS_DIR: ordersDir,
    LOGIN_ID: "test-login",
    PIN: "1234",
    WEBHOOK_URL: "",
    NOTIFY: "",
    AUTO_CONFIRM: "",
    INTERVAL: "1",
  };

  const child = spawn(
    process.execPath,
    ["bot.js", "Item 1", "--qty", "2", "--yes"],
    {
      cwd: ROOT,
      env: childEnv,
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

  const exitCode = await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(exitCode, 0, output);
  assert.equal(calls.inserted.length, 1, output);
  assert.equal(calls.payments.length, 1, output);
  assert.equal(calls.inserted[0].items.length, 1);
  assert.equal(calls.inserted[0].items[0].ides, "Item 1");
  assert.equal(calls.inserted[0].items[0].quantity, 2);
  assert.equal(calls.inserted[0].ItemTotal, "80.00");
  assert.equal(calls.payments[0].OrderAmount, "80.00");
  assert.equal(calls.qr, 1);

  const state = JSON.parse(readFileSync(join(ordersDir, "state.json"), "utf8"));
  assert.equal(state.lastOrder.orderNumber, "ORDCLI");
  assert.equal(state.lastOrder.qty, 2);
  assert.equal(state.lastOrder.total, 80);
  assert.ok(
    readdirSync(ordersDir).some((name) => name === "order-ORDCLI-qr.png"),
    "CLI should still save the local QR PNG"
  );

  // The paid-order guard must block a second manual run in the same session.
  const repeat = spawn(
    process.execPath,
    ["bot.js", "Item 1", "--yes"],
    {
      cwd: ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let repeatOutput = "";
  repeat.stdout.on("data", (chunk) => {
    repeatOutput += chunk.toString();
  });
  repeat.stderr.on("data", (chunk) => {
    repeatOutput += chunk.toString();
  });
  const repeatExit = await new Promise((resolve) => repeat.on("exit", resolve));
  assert.equal(repeatExit, 1, repeatOutput);
  assert.match(repeatOutput, /Refusing to order/, repeatOutput);
  assert.equal(calls.inserted.length, 1, "guard must block a second CLI run");
  assert.equal(calls.payments.length, 1, "guard must block a second payment");

  console.log("cli tests passed");
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
