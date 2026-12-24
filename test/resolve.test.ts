import path from "node:path";
import { describe, expect, it } from "vitest";
import { trackedFiles } from "../src/candidates.js";
import { Packages } from "../src/packages.js";
import { relative } from "../src/paths.js";
import { Resolver } from "../src/resolve.js";
import { jest } from "../src/runners/jest.js";
import { vitest } from "../src/runners/vitest.js";
import { repo } from "./fixture.js";

const root = repo({
  "package.json": {
    workspaces: ["packages/*", "!packages/skip"],
    scripts: { test: "vitest run", "test:a": "jest a", "test:b": "jest b", all: "run-s test:*", pretest: "jest pre", build: "node build.js" },
  },
  "packages/one/package.json": { name: "@x/one", scripts: { test: "jest one" } },
  "packages/two/package.json": { name: "@x/two", scripts: { test: "jest two" } },
  "packages/skip/package.json": { name: "skip", scripts: { test: "jest skip" } },
  "build.js": "console.log(1)",
  "commented.js": "/* runs in the test job */\n// test\nconsole.log(1)",
  "tests.js": "require('child_process')",
});
const resolver = new Resolver(root, new Packages(root, trackedFiles(root)), [vitest, jest]);

function calls(run: string, env: Record<string, string> = {}): string[] {
  return resolver.resolve(run, root, env).calls.map(({ call }) => `${relative(root, call.cwd)}: ${[call.runner, ...call.args].join(" ")}`);
}
const unclear = (run: string): string[] => resolver.resolve(run, root).unclear.map((item) => item.problem);

describe("commands that reach a runner", () => {
  it.each<[string, string[]]>([
    ["npx --yes vitest@3 run a", [".: vitest a"]],
    ["pnpm exec jest a", [".: jest a"]],
    ["pnpm jest a", [".: jest a"]],
    ["yarn jest a", [".: jest a"]],
    ["npm exec -- jest a", [".: jest a"]],
    ["node --experimental-vm-modules node_modules/jest/bin/jest.js a", [".: jest a"]],
    ["./node_modules/.bin/vitest run", [".: vitest"]],
    ["cross-env TZ=UTC NODE_ENV=test jest a", [".: jest a"]],
    ["CI=1 jest 'a b'", [".: jest a b"]],
    ["bash -c 'cd packages/one && jest'", ["packages/one: jest"]],
    ["(cd packages/one && jest x); jest y", ["packages/one: jest x", ".: jest y"]],
    ["if [ -f x ]; then\n  jest a \\\n    b\nfi", [".: jest a b"]],
    ["jest a > log.txt 2>&1 | tee out", [".: jest a"]],
    ["cat <<EOF\njest no\nEOF\njest yes", [".: jest yes"]],
    ["# jest no\njest yes # jest no", [".: jest yes"]],
    ["npm test", [".: jest pre", ".: vitest"]],
    ["npm t -- x --shard=1/2", [".: jest pre", ".: vitest x"]],
    ["yarn run test:a c", [".: jest a c"]],
    ["npm run all", [".: jest a", ".: jest b"]],
    ["npm run test --workspace=@x/one", ["packages/one: jest one"]],
    ["npm test -w packages/two", ["packages/two: jest two"]],
    ["npm test --workspaces", ["packages/one: jest one", "packages/two: jest two"]],
    ["npm --prefix packages/one test", ["packages/one: jest one"]],
    ["pnpm -r test", ["packages/one: jest one", "packages/two: jest two"]],
    ["pnpm --filter '@x/*' --filter '!@x/two' test", ["packages/one: jest one"]],
    ["pnpm --filter ./packages/two run test extra", ["packages/two: jest two extra"]],
    ["pnpm --filter @x/one exec vitest run", ["packages/one: vitest"]],
    ["yarn workspace @x/one test", ["packages/one: jest one"]],
    ["yarn workspaces foreach -A run test", ["packages/one: jest one", "packages/two: jest two"]],
    ["concurrently -k 'jest a' npm:test:b", [".: jest a", ".: jest b"]],
    ["echo jest && npm ci && npm run build", []],
    ["jest --version", []],
    ['pnpm run "/^test:.*/"', [".: jest a", ".: jest b"]],
    ["npm cit", [".: jest pre", ".: vitest"]],
    ["bunx jest a && bun jest b", [".: jest a", ".: jest b"]],
  ])("%s", (run, expected) => {
    expect(calls(run)).toEqual(expected);
    expect(unclear(run)).toEqual([]);
  });

  it("uses known variables", () => {
    expect(calls("jest $ARGS", { ARGS: "a b" })).toEqual([".: jest a b"]);
    expect(calls("export D=a; jest $D")).toEqual([".: jest a"]);
  });

  it("passes the environment on", () => {
    const [found] = resolver.resolve("A=1 jest", root, { B: "2", C: "${{ secrets.C }}" }).calls;
    expect(found?.call.env).toEqual({ A: "1", B: "2" });
  });
});

describe("commands that are unclear", () => {
  it.each([
    "npx turbo run test",
    "nx affected -t lint test",
    "make",
    "npx playwright test",
    "node --test",
    "node tests.js",
    "jest ${{ inputs.path }}",
    "jest $UNKNOWN",
    "cd $DIR && jest",
    "$RUNNER test",
    "echo $(npx jest)",
    "npm run missing",
    "pnpm --filter '...[origin/main]' test",
    "jest --findRelatedTests a.js",
    "some-test-tool",
    "bun test",
    "deno task test",
    "vp test --run",
  ])("%s", (run) => {
    expect(calls(run)).toEqual([]);
    expect(unclear(run)).toHaveLength(1);
  });
});

describe("commands that are unrelated", () => {
  it.each(["npx turbo run build lint --filter web", "npx playwright install --with-deps", "node build.js", "pnpm install", "npx tsc", "npx orphan-tests --format github", "echo $(pnpm store path)", "npm run missing --if-present", "npm clean-install", "npm stage publish test.tgz", "bun commented.js", "bun run build.js", "deno publish", "vp lint test", "pnpm --filter ${{ x }} run build"])(
    "%s",
    (run) => {
      expect(calls(run)).toEqual([]);
      expect(unclear(run)).toEqual([]);
    },
  );
});

it("keeps paths absolute", () => {
  const [found] = resolver.resolve("cd packages/one && jest", root).calls;
  expect(path.isAbsolute(found!.call.cwd)).toBe(true);
});
