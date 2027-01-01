import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { trackedFiles } from "../src/candidates.js";
import { TrackedFiles } from "../src/files.js";
import { relative } from "../src/paths.js";
import { bunTest } from "../src/runners/bun.js";
import { check, CI, repo, workflow, type Files } from "./fixture.js";

// Every file here would leave a mark and fail if Bun ran it.
const body = 'require("node:fs").writeFileSync(require("node:path").join(__dirname, "marker"), ""); throw new Error("repo code was executed");';
const files: Files = {
  "package.json": { private: true },
  "a.test.ts": body,
  "b_spec.js": body,
  "c-test.ts": body,
  "src/a.test.ts": body,
  "src/plain.ts": body,
  "src/deep/d.spec.tsx": body,
  ".hidden/h.test.ts": body,
  "packages/one/one.test.ts": body,
  "packages/one/src/two.test.ts": body,
  "with space/s [1].test.ts": body,
};

async function list(args: string[], extra: Files = {}, cwd = "."): Promise<string[]> {
  const dir = repo({ ...files, ...extra });
  const found = await bunTest(dir, new TrackedFiles(dir, trackedFiles(dir))).listFiles({ runner: "bun", cwd: path.join(dir, cwd), args });
  expect(readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file) === "marker")).toEqual([]);
  return found.map((file) => relative(dir, file)).sort();
}

describe("bun test", () => {
  it.each<[string, string[], string[]]>([
    ["no arguments", [], ["a.test.ts", "b_spec.js", "packages/one/one.test.ts", "packages/one/src/two.test.ts", "src/a.test.ts", "src/deep/d.spec.tsx", "with space/s [1].test.ts"]],
    ["a filter", ["a.test"], ["a.test.ts", "src/a.test.ts"]],
    ["a file", ["./a.test.ts"], ["a.test.ts"]],
    ["a folder", ["./src"], ["src/a.test.ts", "src/deep/d.spec.tsx"]],
    ["a file without a test name", ["./src/plain.ts"], ["src/plain.ts"]],
    ["a filter for a file without a test name", ["src/plain.ts"], []],
    ["a filter that only the temporary folder would match", ["orphan-tests"], []],
    ["--path-ignore-patterns", ["--path-ignore-patterns", "src/**", "a.test"], ["a.test.ts"]],
    ["two arguments for one file", ["./src", "./src/a.test.ts"], ["src/a.test.ts", "src/deep/d.spec.tsx"]],
    ["a pattern, which Bun does not support", ["src/*.test.ts"], []],
  ])("lists files with real Bun for %s, without running them", async (_, args, expected) => {
    expect(await list(args)).toEqual(expected);
  });

  it("starts in the folder of the command", async () => {
    expect(await list([], {}, "packages/one")).toEqual(["packages/one/one.test.ts", "packages/one/src/two.test.ts"]);
    expect(await list(["../../src/a.test.ts"], {}, "packages/one")).toEqual(["src/a.test.ts"]);
  });

  it("follows bunfig.toml without running its preload scripts", async () => {
    const config = 'preload = ["./setup.ts"]\n[test]\npreload = ["./setup.ts"]\nroot = "src" # comment\npathIgnorePatterns = [\n  "**/deep/**",\n]\n';
    expect(await list([], { "bunfig.toml": config, "setup.ts": body })).toEqual(["src/a.test.ts"]);
    expect(await list([], { "packages/one/bunfig.toml": '[test]\nroot = "../../src"\n' }, "packages/one")).toEqual(["src/a.test.ts", "src/deep/d.spec.tsx"]);
    // Bun only reads the config in the folder it runs in.
    expect(await list([], { "bunfig.toml": config }, "packages/one")).toEqual(["packages/one/one.test.ts", "packages/one/src/two.test.ts"]);
  });

  it("refuses another version than the repo asks for", async () => {
    await expect(list([], { "package.json": { packageManager: "bun@1.0.1" } })).rejects.toThrow("package.json asks for Bun 1.0.1");
    await expect(list([], { ".bun-version": "1.0\n" }, "packages/one")).rejects.toThrow(".bun-version asks for Bun 1.0,");
    await expect(list([], { [CI]: "      bun-version: '1.0.x' # old\n" })).rejects.toThrow("ci.yml asks for Bun 1.0,");
    expect(await list(["./a.test.ts"], { "package.json": { packageManager: "bun@1" }, [CI]: "      bun-version: latest\n" })).toEqual(["a.test.ts"]);
  });

  it("refuses what it cannot know", async () => {
    await expect(list([".."])).rejects.toThrow("outside the repo");
    await expect(list([], { "bunfig.toml": "[test\n" })).rejects.toThrow("bunfig.toml could not be read");
    await expect(list([], { "bunfig.toml": '[test]\nroot = "../.."\n' })).rejects.toThrow("outside the repo");
    const dir = repo(files);
    const call = { runner: "bun", cwd: dir, args: [], env: { BUN_OPTIONS: "--path-ignore-patterns=src/**" } };
    await expect(bunTest(dir, new TrackedFiles(dir, trackedFiles(dir))).listFiles(call)).rejects.toThrow("BUN_OPTIONS");
  });

  it("finds the test that CI misses", async () => {
    const test = 'import { test } from "bun:test";\ntest("x", () => {});\n';
    const { status } = await check({
      [CI]: workflow(["bun run test", "bun --cwd=packages/one test"]),
      "package.json": { scripts: { test: "bun test src" } },
      "src/a.test.ts": test,
      "packages/one/b.test.ts": test,
      "tools/c.test.ts": test,
    });
    expect(status).toEqual({ "src/a.test.ts": "runs", "packages/one/b.test.ts": "runs", "tools/c.test.ts": "never-runs" });
  });

  it("removes its temporary copy", async () => {
    const before = new Set(readdirSync(tmpdir()));
    await list([], { "only-here.test.ts": body });
    await expect(list([], { "only-here.test.ts": body, "bunfig.toml": "[test\n" })).rejects.toThrow();
    const left = readdirSync(tmpdir()).filter((name) => name.startsWith("orphan-tests-") && !before.has(name) && existsSync(path.join(tmpdir(), name, "only-here.test.ts")));
    expect(left).toEqual([]);
  });
});
