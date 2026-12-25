import path from "node:path";
import { describe, expect, it } from "vitest";
import { trackedFiles } from "../src/candidates.js";
import { TrackedFiles } from "../src/files.js";
import { Packages } from "../src/packages.js";
import { Resolver } from "../src/resolve.js";
import { jest } from "../src/runners/jest.js";
import { check, CI, jestFile, repo, workflow, type Files } from "./fixture.js";

const files = {
  "package.json": { packageManager: "npm@11.0.0", workspaces: ["apps/*", "packages/*"], scripts: { test: "jest root-test", lint: "jest root-lint" } },
  "turbo.json": `{
    // Comments and trailing commas are allowed.
    "tasks": {
      "build": { "dependsOn": ["^build"] },
      "test": { "dependsOn": ["build"] },
      "api#test": { "dependsOn": ["prep"] },
      "prep": {},
      "lint": {},
      "//#lint": {},
      "e2e": { "with": ["api#prep"] }, /* "off": {} */
    },
  }`,
  "apps/web/package.json": { name: "web", scripts: { build: "jest web-build", test: "jest web-test", lint: "jest web-lint", e2e: "jest web-e2e" }, dependencies: { "@x/ui": "workspace:*" } },
  "apps/web/turbo.json": { extends: ["//"], tasks: { lint: { extends: false }, test: { dependsOn: ["$TURBO_EXTENDS$", "^test"] } } },
  "apps/api/package.json": { name: "api", scripts: { prep: "jest api-prep", test: "jest api-test", build: "jest api-build" }, dependencies: { "@x/ui": "npm:@x/ui@1.0.0" } },
  "packages/ui/package.json": { name: "@x/ui", version: "2.0.0", scripts: { build: "jest ui-build", test: "jest ui-test", lint: "jest ui-lint" } },
};

// Each row was compared with `turbo --dry=json` (2.11.17).
const table: [command: string, cwd: string, expected: string][] = [
  ["turbo run test", ".", "api-prep api-test ui-build ui-test web-build web-test"],
  ["turbo test --only", ".", "api-test ui-test web-test"],
  ["turbo run test --filter=api", ".", "api-prep api-test"],
  ["turbo run test -F web --only --concurrency 2", ".", "web-test"],
  ["turbo run test --filter=./packages/*", ".", "ui-build ui-test"],
  ["turbo run test --filter=!web --filter=!{./apps/api}", ".", "ui-build ui-test"],
  ["turbo run lint", ".", "root-lint ui-lint"],
  ["turbo run lint --filter=//", ".", "root-lint"],
  ["turbo run build --filter=web...", ".", "ui-build web-build"],
  ["turbo run build --filter=...^@x/ui --only", ".", "web-build"],
  ["turbo run web#build --only", ".", "web-build"],
  ["turbo run e2e", ".", "api-prep web-e2e"],
  ["turbo run test --only", "apps/web", "web-test"],
  ["turbo run test --only", "apps", "api-test web-test"],
];

function resolverFor(content: Files): { resolver: Resolver; root: string } {
  const root = repo(content);
  const tracked = trackedFiles(root);
  return { root, resolver: new Resolver(root, new Packages(root, tracked), [jest], new TrackedFiles(root, tracked)) };
}
const { root, resolver } = resolverFor(files);
const calls = (run: string, cwd = "."): string[] =>
  resolver.resolve(run, path.join(root, cwd)).calls.map(({ call }) => call.args.join(" ")).sort();
const unclear = (run: string, from = resolver, dir = root): string[] => from.resolve(run, dir).unclear.map((item) => item.problem);

describe("turbo", () => {
  it.each(table)("%s in %s", (run, cwd, expected) => {
    expect(calls(run, cwd)).toEqual(expected.split(" "));
    expect(unclear(run)).toEqual([]);
  });

  it("passes arguments only to the tasks that were named", () => {
    expect(calls("npx turbo run test --filter=web -- --ci x")).toEqual(["ui-build", "ui-test --ci x", "web-build", "web-test --ci x"]);
  });

  it("treats changed packages as all packages, because every package changes at some point", () => {
    const all = calls("turbo run test");
    for (const flag of ["--affected", "--filter=[HEAD^1]", "--filter=...[origin/main]"]) expect(calls(`turbo run test ${flag}`)).toEqual(all);
  });

  it.each(["turbo run test --dry=json", "turbo run test --graph", "turbo prune web", "turbo login", "turbo run build --filter=${{ inputs.app }}"])("runs no test: %s", (run) => {
    expect(calls(run)).toEqual([]);
    expect(unclear(run)).toEqual([]);
  });

  it.each([
    ["turbo run test --filter=nope*", "matches no package"],
    ["turbo run test --filter=${{ inputs.app }}", "only known when CI runs"],
    ["turbo run test $FLAGS", "only known when CI runs"],
    ["turbo run test --filter=tag:ci", "is not supported"],
    ["turbo run test --filter=![main]", "is not supported"],
    ["turbo run test --since=main", "is not supported"],
    ["turbo run missing-test", "no task called missing-test"],
  ])("is unclear: %s", (run, problem) => {
    expect(calls(run)).toEqual([]);
    expect(unclear(run)).toEqual([expect.stringContaining(problem)]);
  });

  it("does not guess when turbo.json replaces the script or cannot be read", () => {
    const pkg = { "package.json": { scripts: { test: "jest a" } } };
    for (const [config, problem] of [
      ['{ "tasks": { "test": { "command": ["make"] } } }', '"command"'],
      ['{ "futureFlags": { "filterUsingTasks": true }, "tasks": { "test": {} } }', "filterUsingTasks"],
      ["{ tasks", "could not be read"],
    ] as const) {
      const other = resolverFor({ ...pkg, "turbo.json": config });
      expect(unclear("turbo run test", other.resolver, other.root)).toEqual([expect.stringContaining(problem)]);
    }
  });

  it("reads Turbo 1 and repos with one package", () => {
    const one = resolverFor({ "package.json": { scripts: { test: "jest a", build: "jest b" } }, "turbo.json": { pipeline: { build: {}, test: { dependsOn: ["build", "$CI"] } } } });
    expect(one.resolver.resolve("turbo run test", one.root).calls.map(({ call }) => call.args)).toEqual([["a"], ["b"]]);
  });

  it("finds the package that Turbo leaves out", async () => {
    const pkg = (name: string, script: string): object => ({ name, scripts: { [script]: "jest" } });
    const { status, report } = await check({
      [CI]: workflow("npm test"),
      "package.json": { workspaces: ["packages/*"], scripts: { test: "turbo run test" } },
      "turbo.json": { tasks: { test: {} } },
      "packages/a/package.json": pkg("a", "test"),
      "packages/a/a.test.js": jestFile,
      "packages/b/package.json": pkg("b", "tests"),
      "packages/b/b.test.js": jestFile,
    });
    expect(status).toEqual({ "packages/a/a.test.js": "runs", "packages/b/b.test.js": "never-runs" });
    expect(report.files[1]?.reason).toEqual({ code: "script-never-called", package: "packages/b", script: "tests" });
  });
});
