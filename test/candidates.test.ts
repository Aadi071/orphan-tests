import { expect, it } from "vitest";
import { callsTest, findCandidates, trackedFiles } from "../src/candidates.js";
import { repo } from "./fixture.js";

it.each([
  'test("a", () => {})',
  "it.each([1, 2])('a', () => {})",
  "test.each`a`",
  "describe.skip('a', function () {})",
  "test<Context>('a', () => {})",
  "test(name, () => {})",
])("is a test call: %s", (text) => expect(callsTest(text)).toBe(true));

it.each([
  "/x/.test(value)",
  "await(value)",
  "function test(a) {}",
  "const store = { test() { return 1 } }",
  "class A { it(name: string): void { } }",
  "latest(value)",
])("is not a test call: %s", (text) => expect(callsTest(text)).toBe(false));


it("finds Node-style test suffixes without accepting non-test names", () => {
  const dir = repo({
    "src/cart_test.js": 'test("cart", () => {})',
    "src/cart-test.js": 'test("cart", () => {})',
    "src/cart_test.ts": 'test("cart", () => {})',
    "src/cart-test.ts": 'test("cart", () => {})',
    "src/latest.js": 'test("latest", () => {})',
    "src/contest.js": 'test("contest", () => {})',
    "src/helper_test.js": "export const helper = 1;",
    "src/helper-test.ts": "export const helper = 1;",
    "src/cart.test.js": 'test("cart", () => {})',
    "src/cart.spec.ts": 'test("cart", () => {})',
  });

  expect(findCandidates(dir, trackedFiles(dir)).sort()).toEqual([
    "src/cart-test.js",
    "src/cart-test.ts",
    "src/cart.spec.ts",
    "src/cart.test.js",
    "src/cart_test.js",
    "src/cart_test.ts",
  ]);
});
