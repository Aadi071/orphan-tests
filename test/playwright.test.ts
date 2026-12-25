import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyze } from "../src/analyze.js";
import { playwright } from "../src/runners/playwright.js";
import { check, CI, repo, statuses, vitestFile, workflow, type Files } from "./fixture.js";

const spec = (name = "x"): string => `import { test } from "@playwright/test";\ntest("${name}", () => {});\n`;
const parse = (line: string) => playwright.parse(line.split(" "), "/repo");

describe("reading the command", () => {
  it.each<[string, string]>([
    ["playwright test", ""],
    ["playwright test a.spec.ts --headed b", "a.spec.ts b"],
    ["playwright test --shard=1/3 --reporter blob --workers 2 -j 4 -j4 a", "a"],
    ["playwright test -c e2e/pw.config.ts --grep @smoke --grep-invert=slow", "-c e2e/pw.config.ts --grep @smoke --grep-invert=slow"],
    // Without --headed between them, b.spec.ts would become a project.
    ["playwright test --project chromium webkit --headed b.spec.ts", "b.spec.ts --project=chromium --project=webkit"],
    ["playwright test --project=chromium b.spec.ts --no-deps", "b.spec.ts --project=chromium --no-deps"],
    ["playwright test --only-changed=origin/main a", "a"],
    ["playwright test --only-changed origin/main --last-failed", ""],
    ["playwright test -u a", "a"],
    ["playwright test -u all a", "a"],
    ["playwright test --debug a -x", "a"],
    ["playwright test a --headed -- --project=chromium --headed", "a -- --project=chromium --headed"],
  ])("%s", (line, args) => {
    expect(parse(line)).toEqual({ runner: "playwright", cwd: "/repo", args: args ? args.split(" ") : [] });
  });

  it.each(["playwright install --with-deps", "playwright show-report", "playwright merge-reports ./all", "playwright --version", "playwright", "playwright test --list"])(
    "runs nothing: %s",
    (line) => expect(parse(line)).toMatchObject({ runsNothing: true }),
  );

  it("does not guess what an unknown option means", () => {
    expect(parse("playwright test --new-option a.spec.ts")?.problem).toBe("playwright option --new-option is not known");
    expect(parse("playwright test -j=4 a.spec.ts")?.problem).toContain("-j=4");
  });

  it("leaves other programs alone", () => expect(parse("vitest run")).toBeNull());
});

describe("asking Playwright", () => {
  const files: Files = {
    "package.json": { scripts: { e2e: "playwright test", "e2e:mobile": "playwright test --project=mobile" } },
    "playwright.config.ts": `import { defineConfig } from "@playwright/test";
      console.log("a line from the config");
      export default defineConfig({ testDir: "./e2e", projects: [
        { name: "setup", testMatch: /auth\\.setup\\.ts/ },
        { name: "chromium", dependencies: ["setup"], testIgnore: /mobile/ },
        { name: "mobile", testMatch: /mobile.*\\.spec\\.ts/ },
      ] });`,
    "e2e/auth.setup.ts": spec(),
    "e2e/cart.spec.ts": `console.log("a line from a test file");\n${spec("cart @smoke")}`,
    "e2e/deep/pay.spec.ts": spec("pay"),
    "e2e/mobile.spec.ts": spec("mobile"),
    "lost/old.spec.ts": spec(),
  };

  it("runs the files of every project, and nothing outside the test folder", async () => {
    const { status, dir } = await check({ [CI]: workflow("npm run e2e -- --shard=1/4"), ...files });
    const runs = Object.keys(status).filter((file) => status[file] === "runs");
    expect(status["lost/old.spec.ts"]).toBe("never-runs");
    const bin = path.resolve(import.meta.dirname, "../node_modules/@playwright/test/cli.js");
    const own = execFileSync("node", [bin, "test", "--list"], { cwd: dir, encoding: "utf8" });
    const listed = [...own.matchAll(/› ([^:]+):\d+:\d+ ›/g)].map((match) => `e2e/${match[1]!.replaceAll("\\", "/")}`);
    expect(runs.sort()).toEqual([...new Set(listed)].sort());
    expect(runs).toHaveLength(4);
  });

  it("follows projects, the projects they depend on, and names the forgotten script", async () => {
    const { status, report } = await check({ [CI]: workflow("npx playwright test --project chromium --headed"), ...files });
    expect(status).toEqual({
      "e2e/auth.setup.ts": "runs",
      "e2e/cart.spec.ts": "runs",
      "e2e/deep/pay.spec.ts": "runs",
      "e2e/mobile.spec.ts": "never-runs",
      "lost/old.spec.ts": "never-runs",
    });
    expect(report.files.find((file) => file.path === "e2e/mobile.spec.ts")?.reason).toEqual({ code: "script-never-called", package: ".", script: "e2e:mobile" });
  });

  it("follows --grep and file filters", async () => {
    const { status } = await check({ [CI]: workflow(["npx playwright test --grep @smoke --no-deps", "npx playwright test mobile"]), ...files });
    expect(status).toMatchObject({ "e2e/cart.spec.ts": "runs", "e2e/mobile.spec.ts": "runs", "e2e/deep/pay.spec.ts": "never-runs" });
  });

  it("warns about a filter that matches nothing", async () => {
    const { report } = await check({ [CI]: workflow("npx playwright test crat"), ...files });
    expect(report.warnings).toEqual([expect.stringContaining('"playwright test crat" (.github/workflows/ci.yml:6, job test) matches no test files')]);
    expect(report.summary).toMatchObject({ runs: 0, "never-runs": 4, unconfirmed: 0 });
  });

  it.each<[string, string, Files, string]>([
    ["a test file that cannot be loaded", "npx playwright test", { "e2e/broken.spec.ts": `import "./missing.js";\n${spec()}` }, "Cannot find module"],
    ["a project that does not exist", "npx playwright test --project=safari", {}, 'Project(s) "safari" not found'],
    ["a project known only in CI", "npx playwright test --project=${{ inputs.browser }}", {}, "only known when CI runs"],
  ])("is unclear for %s", async (_, run, extra, problem) => {
    const { report } = await check({ [CI]: workflow(run), ...files, ...extra });
    expect(report.unclear).toEqual([expect.objectContaining({ problem: expect.stringContaining(problem) as string })]);
    expect(report.summary).toMatchObject({ runs: 0, "never-runs": 0 });
  });

  it("only doubts its own folder when it is not installed", async () => {
    const outside = path.join(tmpdir(), "orphan-tests-fixtures");
    const dir = repo({ [CI]: workflow("cd e2e && npx playwright test"), "e2e/package-lock.json": "{}", "e2e/a.spec.ts": spec(), "unit/b.test.ts": vitestFile }, outside);
    const report = await analyze({ dir });
    expect(statuses(report)).toEqual({ "e2e/a.spec.ts": "unconfirmed", "unit/b.test.ts": "never-runs" });
    expect(report.unclear[0]?.problem).toContain("Install the dependencies first: npm ci");
  });

  it("starts no web server, setup or test, and leaves earlier results alone", async () => {
    const mark = (name: string): string => `require("node:fs").writeFileSync(${JSON.stringify(name)}, "");`;
    const dir = repo({
      [CI]: workflow("npx playwright test"),
      "package.json": {},
      "playwright.config.js": `module.exports = {
        globalSetup: "./setup.js", globalTeardown: "./teardown.js", outputDir: "results",
        webServer: { command: "node server.js", port: 45873, timeout: 3000 },
        reporter: [["html", { outputFolder: "report", open: "never" }], ["json", { outputFile: "own.json" }]],
      };`,
      "setup.js": `module.exports = () => { ${mark("ran-setup")} };`,
      "teardown.js": `module.exports = () => { ${mark("ran-teardown")} };`,
      "server.js": mark("ran-server"),
      "results/earlier.txt": "keep",
      "a.spec.js": `const { test } = require("@playwright/test");\ntest("a", () => { ${mark("ran-test")} });`,
    });
    const state = (): string => execFileSync("git", ["status", "--porcelain", "--ignored", "-uall"], { cwd: dir, encoding: "utf8" });
    const before = state();
    expect(statuses(await analyze({ dir }))).toEqual({ "a.spec.js": "runs" });
    expect(state()).toBe(before);
  });
});
