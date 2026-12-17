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
const { parseFallbackOrder, chooseFallbackItem } = await import("../foodpark.js");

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

assert.deepEqual(parseFallbackOrder("Masala Dosa | Idli | Filter Coffee", "1,2,1"), [
  { query: "Masala Dosa", qty: 1 },
  { query: "Idli", qty: 2 },
  { query: "Filter Coffee", qty: 1 },
]);
assert.deepEqual(parseFallbackOrder('  "Combo" Special |  Idli  ', undefined), [
  { query: '"Combo" Special', qty: 1 },
  { query: "Idli", qty: 1 },
]);
assert.deepEqual(parseFallbackOrder("Dosa | Idli", "2"), [
  { query: "Dosa", qty: 2 },
  { query: "Idli", qty: 2 },
]);
expectError(() => parseFallbackOrder("Dosa |", "1,1"), /needs an item name/);
expectError(() => parseFallbackOrder("Dosa | Idli", "1,2,3"), /Got 3 quantities for 2 alternatives/);
expectError(() => parseFallbackOrder("Dosa | Idli", "0,1"), /Invalid quantity "0"/);
expectError(() => parseFallbackOrder("Dosa | Idli", "1.5,1"), /Invalid quantity "1\.5"/);
expectError(() => parseFallbackOrder("Dosa | Idli", "1,"), /Invalid quantity list/);

const sampleMenu = [
  { name: "A", pid: "1", sku: "S1", tb: "T1", price: 10, stock: 1, sub: "", stall: "" },
  { name: "B", pid: "2", sku: "S2", tb: "T2", price: 20, stock: 5, sub: "", stall: "" },
  { name: "C", pid: "3", sku: "S3", tb: "T3", price: 30, stock: 5, sub: "", stall: "" },
];
const alternatives = parseFallbackOrder("A | B | C", "2,3,1");
const chosen = chooseFallbackItem(sampleMenu, alternatives);
assert.equal(chosen.selected.item.name, "B");
assert.equal(chosen.selected.qty, 3);
assert.equal(chosen.outcomes.length, 2, "selection must stop at the first ready choice");
assert.equal(chosen.outcomes[0].result, "stock_short");

const firstWins = chooseFallbackItem(
  [
    { ...sampleMenu[0], stock: 5 },
    sampleMenu[1],
  ],
  parseFallbackOrder("A | B", "2,1"),
  { first: false }
);
assert.equal(firstWins.selected.item.name, "A");
assert.equal(firstWins.outcomes.length, 1, "later alternatives must not be evaluated");

const ambiguous = chooseFallbackItem(
  [
    { ...sampleMenu[1], name: "B Special", sku: "S4" },
    { ...sampleMenu[1], name: "B Deluxe", sku: "S5" },
    sampleMenu[2],
  ],
  parseFallbackOrder("B | C", "1,1"),
  { first: false }
);
assert.equal(ambiguous.selected, null);
assert.equal(ambiguous.ambiguous.query, "B");
assert.equal(ambiguous.outcomes.length, 0, "ambiguity must stop instead of falling through");

console.log("parser tests passed");
