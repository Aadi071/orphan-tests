import { readFileSync } from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";

const project = path.resolve(import.meta.dirname, "..");
const schema = JSON.parse(readFileSync(path.join(project, "schema/config.schema.json"), "utf8")) as object;
const validate = new Ajv().compile(schema);

describe("configuration JSON schema", () => {
  it("accepts a complete configuration and omitted optional arrays", () => {
    expect(validate({
      $schema: "https://unpkg.com/orphan-tests@latest/schema/config.schema.json",
      ignore: [{ path: "tests/manual/**", reason: "Needs hardware that CI does not have" }],
      commands: [
        { cwd: "packages/api", run: "vitest run", replaces: "turbo run test" },
        { replaces: "make test" }
      ],
      candidates: ["**/*.check.ts"],
      plugins: ["./my-plugin.mjs"]
    })).toBe(true);
    expect(validate({})).toBe(true);
  });

  it.each([
    ["an unknown top-level key", { typo: [] }],
    ["an ignore entry without a reason", { ignore: [{ path: "tests/manual/**" }] }],
    ["an ignore entry without a path", { ignore: [{ reason: "Intentional" }] }],
    ["a command without run or replaces", { commands: [{ cwd: "packages/api" }] }],
    ["a command with an empty run value", { commands: [{ run: "  " }] }],
    ["a candidate that is not a string", { candidates: [42] }],
    ["a plugin path that is empty", { plugins: [""] }]
  ])("rejects %s", (_description, config) => {
    expect(validate(config)).toBe(false);
  });
});
