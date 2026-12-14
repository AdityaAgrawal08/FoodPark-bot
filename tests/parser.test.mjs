import assert from "node:assert/strict";

process.env.TELEGRAM_BOT_TOKEN = "123456:TEST_TOKEN_abc";
process.env.TELEGRAM_CHAT_ID = "4242";
process.env.TELEGRAM_ALLOWED_USER_IDS = "4242";
process.env.TELEGRAM_API_BASE = "http://127.0.0.1:1";
process.env.LOGIN_ID = "test";
process.env.PIN = "1234";
process.env.INTERVAL = "1";
process.env.MAX_ITEMS = "8";
process.env.MAX_QTY = "10";
process.env.MAX_PENDING_QTY = "20";
process.env.MAX_TOTAL = "500";
process.env.JOB_MAX_MINUTES = "5";
process.env.FOODPARK_STATE_DIR = "/tmp/opencode/fp-parser-state";
process.env.FOODPARK_ORDERS_DIR = "/tmp/opencode/fp-parser-orders";

const { parseOrderCommand } = await import("../foodpark-telegram.js");

function expectError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.match(err.message, pattern);
    return true;
  });
}

assert.deepEqual(parseOrderCommand("Masala Dosa 2, Filter Coffee 1"), [
  { query: "Masala Dosa", key: "masala dosa", qty: 2 },
  { query: "Filter Coffee", key: "filter coffee", qty: 1 },
]);

assert.deepEqual(parseOrderCommand('"Combo 2" 1\nIdli 2'), [
  { query: "Combo 2", key: "combo 2", qty: 1 },
  { query: "Idli", key: "idli", qty: 2 },
]);

assert.deepEqual(parseOrderCommand("Dosa 1, dosa 2"), [
  { query: "Dosa", key: "dosa", qty: 3 },
]);

expectError(() => parseOrderCommand("Dosa"), /needs a quantity/);
expectError(() => parseOrderCommand("Dosa 0"), /not a valid quantity/);
expectError(() => parseOrderCommand("Dosa -1"), /not a valid quantity/);
expectError(() => parseOrderCommand("Dosa 11"), /MAX_QTY/);
expectError(() => parseOrderCommand("Dosa 10, dosa 1"), /MAX_QTY/);
expectError(() => parseOrderCommand(""), /Usage/);
expectError(() => parseOrderCommand("Dosa 1, "), /Empty item/);
expectError(() => parseOrderCommand('"Dosa 1'), /Unclosed quote/);
expectError(
  () =>
    parseOrderCommand(
      "a 1, b 1, c 1, d 1, e 1, f 1, g 1, h 1, i 1"
    ),
  /At most 8/
);

console.log("parser tests passed");
