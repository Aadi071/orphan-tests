import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import { analyze, exitCode } from "../src/analyze.js";
import { pathKey } from "../src/paths.js";
import { render } from "../src/report.js";
import { check, CI, jestFile, repo, vitestFile, workflow } from "./fixture.js";

const project = path.resolve(import.meta.dirname, "..");

describe("F1 candidates", () => {
  it("leaves out helpers, fixtures and build output", async () => {
    const { status } = await check({
      [CI]: workflow("npx vitest run"),
      "a.test.ts": vitestFile,
      "__tests__/b.ts": vitestFile,
      "__tests__/helper.ts": "export const isX = (s: string) => /x/.test(s);",
      "fixtures/c.test.ts": vitestFile,
      "dist/d.test.js": vitestFile,
      "src/build/e.test.ts": vitestFile,
      "types.test.d.ts": "declare function test(): void;",
    });
    expect(Object.keys(status).sort()).toEqual(["__tests__/b.ts", "a.test.ts", "src/build/e.test.ts"]);
  });
});

describe("F2 triggers", () => {
  it("tells automatic from manual", async () => {
    const { status, report } = await check({
      [CI]: workflow("npx vitest run unit", "[push, workflow_dispatch]"),
      ".github/workflows/manual.yml": workflow("npx vitest run slow", "workflow_dispatch"),
      "unit/a.test.ts": vitestFile,
      "slow/b.test.ts": vitestFile,
    });
    expect(status).toEqual({ "unit/a.test.ts": "runs", "slow/b.test.ts": "manual-only" });
    expect(exitCode(report)).toBe(0);
  });
});

describe("F3 scripts", () => {
  it("expands scripts at any depth and passes arguments on", async () => {
    const { status } = await check({
      [CI]: workflow("npm run ci -- unit"),
      "package.json": { scripts: { ci: "npm test --", test: "vitest run" } },
      "unit/a.test.ts": vitestFile,
      "other/b.test.ts": vitestFile,
    });
    // `npm test --` ends in "--", so the argument reaches vitest.
    expect(status).toEqual({ "unit/a.test.ts": "runs", "other/b.test.ts": "never-runs" });
  });

  it("stops on loops", async () => {
    const { status } = await check({
      [CI]: workflow("npm run a"),
      "package.json": { scripts: { a: "npm run b", b: "npm run a" } },
      "a.test.ts": vitestFile,
    });
    expect(status).toEqual({ "a.test.ts": "never-runs" });
  });
});

describe("F4 lists come from the runner", () => {
  const config = { projects: [{ displayName: "a", testMatch: ["<rootDir>/a/**/*.test.js"] }, { displayName: "b", testMatch: ["<rootDir>/b/*.js"] }] };
  const files = { "a/deep/x.test.js": jestFile, "a/skip.spec.js": jestFile, "b/y.test.js": jestFile };

  it("matches Jest", async () => {
    const { dir, status } = await check({ [CI]: workflow("npx jest"), "package.json": {}, "jest.config.json": config, ...files });
    const bin = path.join(project, "node_modules/jest/bin/jest.js");
    const own = JSON.parse(execFileSync("node", [bin, "--listTests", "--json"], { cwd: dir, encoding: "utf8" })) as string[];
    const ours = Object.keys(status).filter((file) => status[file] === "runs");
    expect(ours.map((file) => pathKey(path.join(dir, file))).sort()).toEqual(own.map(pathKey).sort());
    expect(ours).toHaveLength(2);
  });

  it("uses the same project selection for vp test and Vitest", async () => {
    const files = {
      "node_modules/vite-plus/package.json": { name: "vite-plus" },
      "vite.config.js": `export default { test: { projects: [
        { test: { name: "node", include: ["node/*.test.ts"] } },
        { test: { name: "web", include: ["web/*.test.ts"] } },
      ] } };`,
      "node/a.test.ts": vitestFile,
      "web/b.test.ts": vitestFile,
    };
    const direct = await check({ ...files, [CI]: workflow("vitest --run --project node") });
    const wrapped = await check({ ...files, [CI]: workflow("vp test --run --project node") });
    expect(direct.status).toEqual({ "node/a.test.ts": "runs", "web/b.test.ts": "never-runs" });
    expect(wrapped.status).toEqual(direct.status);
  });

  it("does not reuse a direct Vitest listing when Vite+ bundles an unsupported version", async () => {
    const { status } = await check({
      [CI]: workflow(["vitest run unit", "vp test run unit"]),
      "node_modules/vite-plus/package.json": { name: "vite-plus" },
      "node_modules/vite-plus/node_modules/vitest/package.json": { version: "2.0.0", bin: "vitest.mjs" },
      "unit/a.test.ts": vitestFile,
      "other/b.test.ts": vitestFile,
    });
    expect(status).toEqual({ "unit/a.test.ts": "runs", "other/b.test.ts": "unconfirmed" });
  });

  it("matches Vitest", async () => {
    const { dir, status } = await check({
      [CI]: workflow("npx vitest run"),
      "vitest.config.js": 'export default { test: { include: ["a/**/*.test.js"] } };',
      "a/x.test.js": vitestFile,
      "a/y.spec.js": vitestFile,
    });
    const bin = path.join(project, "node_modules/vitest/vitest.mjs");
    const own = execFileSync("node", [bin, "list", "--filesOnly"], { cwd: dir, encoding: "utf8" }).trim().split(/\r?\n/);
    expect(Object.keys(status).filter((file) => status[file] === "runs")).toEqual(own);
  });
});

describe("F5 shards", () => {
  it("ignores --shard and --changed, even with unknown values", async () => {
    const { status } = await check({
      [CI]: `
on: [push]
jobs:
  known:
    strategy: { matrix: { shard: [1, 2, 3, 4] } }
    steps:
      - run: npx vitest run a --shard=\${{ matrix.shard }}/4
  unknown:
    strategy: { matrix: { shard: "\${{ fromJSON(needs.x.outputs.y) }}" } }
    steps:
      - run: npx vitest run b --shard \${{ matrix.shard }}/4 --changed origin/main
`,
      "a/1.test.ts": vitestFile,
      "a/2.test.ts": vitestFile,
      "b/3.test.ts": vitestFile,
    });
    expect(Object.values(status)).toEqual(["runs", "runs", "runs"]);
  });
});

describe("F6 reasons", () => {
  it("names the script that CI forgot, including leftover Jest files", async () => {
    const { report } = await check({
      [CI]: workflow("npm test"),
      "package.json": { scripts: { test: "vitest run new", "test:old": "jest old" } },
      "new/a.test.ts": vitestFile,
      "old/b.test.js": jestFile,
      "lost/c.test.js": jestFile,
    });
    expect(Object.fromEntries(report.files.map((f) => [f.path, f.reason]))).toEqual({
      "new/a.test.ts": undefined,
      "old/b.test.js": { code: "script-never-called", package: ".", script: "test:old" },
      "lost/c.test.js": { code: "no-command-lists-it" },
    });
    expect(exitCode(report)).toBe(1);
  });
});

describe("F7 doubt", () => {
  it("follows a local shell script to its runner", async () => {
    const { status, report } = await check({
      [CI]: workflow("./scripts/ci.sh"),
      "scripts/ci.sh": "npx vitest run",
      "a.test.ts": vitestFile,
    });
    expect(status).toEqual({ "a.test.ts": "runs" });
    expect(exitCode(report)).toBe(0);
  });

  it("reports unconfirmed when an unknown Node option precedes --run", async () => {
    const { status, report } = await check({
      [CI]: workflow("node --title t --run test"),
      "package.json": { scripts: { test: "vitest run" } },
      "a.test.ts": vitestFile,
    });
    expect(status).toEqual({ "a.test.ts": "unconfirmed" });
    expect(exitCode(report)).toBe(2);
  });

  it("reports unconfirmed when the shell script chooses a runner at runtime", async () => {
    const { status, report } = await check({
      [CI]: workflow("./run.sh"),
      "run.sh": 'case "$1" in unit) npx vitest run ;; esac',
      "a.test.ts": vitestFile,
    });
    expect(status).toEqual({ "a.test.ts": "unconfirmed" });
    expect(exitCode(report)).toBe(2);
  });

  it("limits the doubt to the folder of the command", async () => {
    const { status, report } = await check({
      [CI]: workflow(["cd web && cypress run", "npx vitest run nothing-else"]),
      "web/a.test.ts": vitestFile,
      "api/b.test.ts": vitestFile,
    });
    expect(status).toEqual({ "web/a.test.ts": "unconfirmed", "api/b.test.ts": "never-runs" });
    expect(exitCode(report)).toBe(1);
  });

  it("treats a runner that fails as unclear", async () => {
    const { status } = await check({ [CI]: workflow("npx vitest run --project missing"), "a.test.ts": vitestFile });
    expect(status).toEqual({ "a.test.ts": "unconfirmed" });
  });
});

describe("found in real projects", () => {
  it("counts files that a runner lists under any name", async () => {
    const { status } = await check({
      [CI]: workflow("npx vitest run"),
      "vitest.config.js": 'export default { test: { include: ["src/**/test.ts"] } };',
      "src/add/test.ts": vitestFile,
    });
    expect(status).toEqual({ "src/add/test.ts": "runs" });
  });

  it("does not say manual-only while an automatic command is unclear", async () => {
    const files = { "a.test.ts": vitestFile, ".github/workflows/m.yml": workflow("npx vitest run", "workflow_dispatch") };
    const automatic = await check({ ...files, [CI]: workflow("mise test") });
    expect(automatic.status).toEqual({ "a.test.ts": "unconfirmed" });
    const manual = await check({ ...files, [CI]: workflow("mise test", "workflow_dispatch") });
    expect(manual.status).toEqual({ "a.test.ts": "manual-only" });
  });
});

describe("node --test", () => {
  const files = { "t/a.test.mjs": jestFile, "t/deep/b.test.mjs": jestFile, "other/c.test.mjs": jestFile };

  it("finds files that an unquoted ** misses", async () => {
    const unquoted = await check({ [CI]: workflow("node --test t/**/*.test.mjs other/*.test.mjs"), ...files });
    expect(unquoted.status).toEqual({ "t/a.test.mjs": "never-runs", "t/deep/b.test.mjs": "runs", "other/c.test.mjs": "runs" });
    const quoted = await check({ [CI]: workflow('node --test "t/**/*.test.mjs"'), ...files });
    expect(quoted.status).toEqual({ "t/a.test.mjs": "runs", "t/deep/b.test.mjs": "runs", "other/c.test.mjs": "never-runs" });
  });

  it("runs everything when no file is named, and doubts a folder", async () => {
    expect((await check({ [CI]: workflow("node --test"), ...files })).report.summary.runs).toBe(3);
    expect((await check({ [CI]: workflow("node --test t"), ...files })).report.summary.unconfirmed).toBe(3);
  });

  it("counts a test file that is started directly", async () => {
    const { status } = await check({ [CI]: workflow("node t/a.test.mjs"), ...files });
    expect(status["t/a.test.mjs"]).toBe("runs");
    expect(status["other/c.test.mjs"]).toBe("never-runs");
  });
});

describe("F8 empty commands", () => {
  it("names a filter that matches nothing", async () => {
    const { report } = await check({ [CI]: workflow("npx vitest run tset/"), "test/a.test.ts": vitestFile });
    expect(report.warnings).toEqual([expect.stringContaining('"vitest run tset/" (.github/workflows/ci.yml:6, job test) matches no test files')]);
  });
});

describe("F9 ignore list", () => {
  it("ignores with a reason and warns about old entries", async () => {
    const { status, report } = await check({
      [CI]: workflow("npx vitest run unit"),
      "orphan-tests.config.json": {
        ignore: [
          { path: "manual/**", reason: "Needs a card reader" },
          { path: "gone.test.ts", reason: "Old" },
        ],
      },
      "unit/a.test.ts": vitestFile,
      "manual/b.test.ts": vitestFile,
    });
    expect(status["manual/b.test.ts"]).toBe("ignored");
    expect(report.warnings).toEqual(['Ignore entry "gone.test.ts" matches no file and can be removed']);
  });

  it("rejects an entry without a reason", async () => {
    await expect(check({ "orphan-tests.config.json": { ignore: [{ path: "a" }] } })).rejects.toThrow('needs a "reason"');
  });
});

describe("F10 extra commands", () => {
  const files = { [CI]: workflow("npx turbo run test"), "api/a.test.ts": vitestFile, "web/b.test.ts": vitestFile };

  it("treats them as if CI ran them", async () => {
    const { status } = await check({ ...files, "orphan-tests.config.json": { commands: [{ cwd: "api", run: "vitest run" }] } });
    expect(status).toEqual({ "api/a.test.ts": "runs", "web/b.test.ts": "unconfirmed" });
  });

  it("clears the command named in replaces", async () => {
    const { status } = await check({
      ...files,
      "orphan-tests.config.json": { commands: [{ cwd: "api", run: "vitest run", replaces: "turbo run test" }] },
    });
    expect(status).toEqual({ "api/a.test.ts": "runs", "web/b.test.ts": "never-runs" });
  });
});

describe("F11 output", () => {
  it("follows the schema and writes annotations", async () => {
    const { report } = await check({
      [CI]: workflow(["npx vitest run a", "cd c && npx turbo test"]),
      ".github/workflows/m.yml": workflow("npx vitest run d", "workflow_dispatch"),
      "orphan-tests.config.json": { ignore: [{ path: "e/**", reason: "x" }] },
      "a/a.test.ts": vitestFile,
      "b/b,1.test.ts": vitestFile,
      "c/c.test.ts": vitestFile,
      "d/d.test.ts": vitestFile,
      "e/e.test.ts": vitestFile,
    });
    expect(report.summary).toEqual({ runs: 1, "manual-only": 1, "never-runs": 1, unconfirmed: 1, ignored: 1 });
    const validate = new Ajv().compile(JSON.parse(readFileSync(path.join(project, "schema/report.schema.json"), "utf8")) as object);
    validate(JSON.parse(render(report, "json")));
    expect(validate.errors).toBeNull();
    expect(render(report, "github")).toContain("::error file=b/b%2C1.test.ts::CI never runs this test file: no test command lists it");
    expect(render(report, "text")).toContain("5 test files: 1 run in CI, 1 never-runs, 1 unconfirmed, 1 manual-only, 1 ignored");
  });
});

describe("F12 plugins", () => {
  const plugin = path.join(project, "examples/node-test-plugin.mjs");
  const files = { "a/a.test.js": jestFile, "b/b.test.js": jestFile };

  it("runs the sample runner plugin", async () => {
    const { status } = await check({
      [CI]: workflow('node --test "a/*.test.js"'),
      "plugin.mjs": readFileSync(plugin, "utf8"),
      "orphan-tests.config.json": { plugins: ["./plugin.mjs"] },
      ...files,
    });
    expect(status).toEqual({ "a/a.test.js": "runs", "b/b.test.js": "never-runs" });
  });

  it("accepts another CI system", async () => {
    const dir = repo({ "package.json": {}, ...files, ".gitlab-ci.yml": "" });
    const report = await analyze({
      dir,
      plugins: [
        { ci: [{ name: "gitlab", collect: async ({ root }) => [{ run: "npx jest a/a", cwd: root, trigger: "automatic", source: { file: ".gitlab-ci.yml" } }] }] },
      ],
    });
    expect(report.summary).toMatchObject({ runs: 1, "never-runs": 1 });
  });
});

describe("safety", () => {
  it("runs no test and leaves the repo unchanged", async () => {
    const marker = (kind: string): string => `require("node:fs").writeFileSync(${JSON.stringify(kind)}, ""); test("x", () => {});`;
    const dir = repo({
      [CI]: workflow(["npx vitest run --coverage --outputFile=out.json v", "npx jest --json --outputFile=out.json j"]),
      "package.json": {},
      "vitest.config.js": "export default {};",
      "v/a.test.js": 'import fs from "node:fs"; fs.writeFileSync("ran-v", ""); test("x", () => {});',
      "j/b.test.js": marker("ran-j"),
    });
    const state = (): string => execFileSync("git", ["status", "--porcelain", "--ignored", "-uall"], { cwd: dir, encoding: "utf8" });
    const before = state();
    const report = await analyze({ dir });
    expect(report.summary.runs).toBe(2);
    expect(state()).toBe(before);
  });

  it("says what to install", async () => {
    const dir = repo({ [CI]: workflow("npx jest"), "pnpm-lock.yaml": "", "a.test.js": jestFile }, path.join(tmpdir(), "orphan-tests-fixtures"));
    await expect(analyze({ dir })).rejects.toThrow("pnpm install");
  });

  it("stops when only another CI system is used", async () => {
    await expect(check({ ".gitlab-ci.yml": "", "a.test.js": jestFile })).rejects.toThrow("Only GitHub Actions is supported");
  });
});
