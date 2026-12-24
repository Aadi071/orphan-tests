import { expect, it } from "vitest";
import { callsTest } from "../src/candidates.js";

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
