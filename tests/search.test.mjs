import assert from "node:assert/strict";
import { rankMenuMatches } from "../foodpark.js";

const menu = [
  { name: "Chicken Biryani with egg", price: 120, stock: 5 },
  { name: "Chicken Biryani with chicken", price: 140, stock: 3 },
  { name: "Chick Biryani Special", price: 110, stock: 2 },
  { name: "Chicken 65", price: 90, stock: 5 },
  { name: "Veg Biryani", price: 80, stock: 5 },
  { name: "Masala Dosa", price: 50, stock: 5 },
  { name: "Masala Dosa Special", price: 70, stock: 5 },
];

function names(query) {
  return rankMenuMatches(menu, query).map((item) => item.name);
}

const chickenBiryanis = names("Chicken Biryani");
assert.deepEqual(
  chickenBiryanis,
  ["Chicken Biryani with chicken", "Chicken Biryani with egg", "Chick Biryani Special"]
);
assert.ok(!chickenBiryanis.includes("Chicken 65"));
assert.ok(!chickenBiryanis.includes("Veg Biryani"));

assert.deepEqual(names("Chicken Biryani with egg"), ["Chicken Biryani with egg"]);
assert.deepEqual(names("chicken biryani with EGG"), ["Chicken Biryani with egg"]);
assert.deepEqual(names("Masala Dosa"), ["Masala Dosa"]);

const typo = names("Chiken Biryani");
assert.deepEqual(typo, ["Chicken Biryani with chicken", "Chicken Biryani with egg"]);

assert.deepEqual(names("Biryani"), [
  "Chick Biryani Special",
  "Chicken Biryani with chicken",
  "Chicken Biryani with egg",
  "Veg Biryani",
]);

assert.deepEqual(names("not on the menu"), []);
assert.deepEqual(names(""), []);

console.log("search tests passed");
