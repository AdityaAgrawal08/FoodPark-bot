import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const temp = mkdtempSync("/tmp/opencode/fp-fallback-");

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

let menuForCall = () => [];
let paymentResult = "1|paid";
let calls = { menu: 0, orders: 0, inserted: [], payments: [], qr: 0 };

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
      return json(res, 200, menuForCall(calls.menu));
    }
    if (url.pathname === "/api/getstudWBalinfo") {
      return json(res, 200, [{ bal: 500 }]);
    }
    if (url.pathname === "/api/GetOrderIdDetails") {
      calls.orders += 1;
      return json(res, 200, [{ OrderNo: `ORD-FALLBACK-${calls.orders}` }]);
    }
    if (url.pathname === "/api/GetOutletListInsert") {
      calls.inserted.push(body);
      return json(res, 200, 1);
    }
    if (url.pathname === "/api/OnlineWPayment") {
      calls.payments.push(body);
      return json(res, 200, paymentResult);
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

async function runCli(args, menuFactory, { paymentReply = "1|paid" } = {}) {
  calls = { menu: 0, orders: 0, inserted: [], payments: [], qr: 0 };
  menuForCall = menuFactory;
  paymentResult = paymentReply;
  const ordersDir = mkdtempSync(join(temp, "orders-"));

  const child = spawn(process.execPath, ["bot.js", ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      FOODPARK_API: apiBase,
      FOODPARK_ORDERS_DIR: ordersDir,
      LOGIN_ID: "test-login",
      PIN: "1234",
      WEBHOOK_URL: "",
      NOTIFY: "",
      AUTO_CONFIRM: "",
      INTERVAL: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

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

  return { exitCode, output, calls };
}

try {
  // A short first choice falls through to the second choice in the same
  // iteration, and exactly one item is inserted and paid for.
  {
    const result = await runCli(
      ["Item A | Item B | Item C", "--qty", "2,3,4", "--yes"],
      () => [
        menuItem("Item A", 10, 1, "A"),
        menuItem("Item B", 20, 5, "B"),
        menuItem("Item C", 30, 5, "C"),
      ]
    );
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.calls.menu, 1, "all alternatives must use one menu snapshot");
    assert.equal(result.calls.orders, 1, "only one order number may be reserved");
    assert.equal(result.calls.inserted.length, 1, "only one insert may be sent");
    assert.equal(result.calls.inserted[0].items.length, 1, "only one line may be inserted");
    assert.equal(result.calls.inserted[0].items[0].ides, "Item B");
    assert.equal(result.calls.inserted[0].items[0].quantity, 3);
    assert.equal(result.calls.inserted[0].ItemTotal, "60.00");
    assert.equal(result.calls.payments.length, 1);
    assert.equal(result.calls.payments[0].OrderAmount, "60.00");
    assert.equal(result.calls.qr, 1);
    assert.match(result.output, /Item A x2 not ready/);
    assert.match(result.output, /Selected: Item B x3/);
  }

  // When several alternatives are ready, the leftmost wins.
  {
    const result = await runCli(
      ["Item A | Item B", "--qty", "1,1", "--yes"],
      () => [menuItem("Item A", 10, 2, "A"), menuItem("Item B", 5, 10, "B")]
    );
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.calls.menu, 1);
    assert.equal(result.calls.inserted.length, 1);
    assert.equal(result.calls.inserted[0].items[0].ides, "Item A");
    assert.equal(result.calls.inserted[0].items[0].quantity, 1);
    assert.equal(result.calls.payments.length, 1);
  }

  // If none are ready, wait for the interval and start again from priority 1.
  {
    const result = await runCli(
      ["Item A | Item B", "--qty", "2,1", "--yes"],
      (call) =>
        call === 1
          ? [menuItem("Item A", 10, 1, "A"), menuItem("Item B", 20, 0, "B")]
          : [menuItem("Item A", 10, 2, "A"), menuItem("Item B", 20, 5, "B")]
    );
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.calls.menu, 2, "must retry after one interval");
    assert.equal(result.calls.orders, 1);
    assert.equal(result.calls.inserted.length, 1);
    assert.equal(result.calls.inserted[0].items.length, 1);
    assert.equal(result.calls.inserted[0].items[0].ides, "Item A");
    assert.equal(result.calls.inserted[0].items[0].quantity, 2);
    assert.equal(result.calls.payments.length, 1);
    assert.match(result.output, /No alternative is available/);
  }

  // Once an alternative is selected and reserved, a payment failure must not
  // fall through to another choice or create a second order.
  {
    const result = await runCli(
      ["Item A | Item B", "--qty", "1,1", "--yes"],
      () => [menuItem("Item A", 10, 5, "A"), menuItem("Item B", 20, 5, "B")],
      { paymentReply: "9|NO STOCK" }
    );
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.calls.menu, 1);
    assert.equal(result.calls.orders, 1, "must not reserve a fallback after payment fails");
    assert.equal(result.calls.inserted.length, 1);
    assert.equal(result.calls.inserted[0].items.length, 1);
    assert.equal(result.calls.inserted[0].items[0].ides, "Item A");
    assert.equal(result.calls.payments.length, 1, "must not pay a fallback item");
    assert.match(result.output, /will NOT retry/);
  }

  // An ambiguous preferred choice must stop safely rather than fall through.
  {
    const result = await runCli(
      ["Dosa | Idli", "--qty", "1,1", "--yes", "--once"],
      () => [
        menuItem("Dosa Special", 10, 5, "DS"),
        menuItem("Dosa Deluxe", 12, 5, "DD"),
        menuItem("Idli", 8, 5, "I"),
      ]
    );
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.calls.menu, 1);
    assert.equal(result.calls.orders, 0);
    assert.equal(result.calls.inserted.length, 0);
    assert.equal(result.calls.payments.length, 0);
    assert.match(result.output, /Multiple items match "Dosa"/);
  }

  // --list shows only in-stock item names and quantities, sorted by stock
  // ascending, without descriptions, prices, or stall tags.
  {
    const result = await runCli(["--list"], () => [
      { ...menuItem("Item A", 10, 2, "A"), skudes: "DESIR" },
      { ...menuItem("Item B", 20, 7, "B"), skudes: "TAWAZ" },
      { ...menuItem("Item C", 30, 0, "C"), skudes: "DESIR" },
      { ...menuItem("Item D", 40, 5, "D"), skudes: "GO GRILL" },
    ]);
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

  console.log("fallback tests passed");
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  rmSync(temp, { recursive: true, force: true });
}
