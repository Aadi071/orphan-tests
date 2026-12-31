import { describe, expect, it } from "vitest";
import { render } from "../src/report.js";
import type { Report } from "../src/types.js";

const report: Report = {
  version: 1,
  summary: { runs: 1, "manual-only": 1, "never-runs": 2, unconfirmed: 1, ignored: 1 },
  files: [
    { path: "specs/lost.test.ts", status: "never-runs", reason: { code: "no-command-lists-it" } },
    { path: "specs/a|b`c.test.ts", status: "never-runs", reason: { code: "script-never-called", package: ".", script: "test|old`" } },
    { path: "specs/maybe.test.ts", status: "unconfirmed", reason: { code: "unclear-command", commands: ["pnpm test --filter `web|api`"] } },
    { path: "specs/manual.test.ts", status: "manual-only", reason: { code: "only-manual-workflow", workflows: ["manual.yml"] } },
    { path: "specs/covered.test.ts", status: "runs" },
    { path: "specs/ignored.test.ts", status: "ignored", reason: { code: "ignored-by-config", text: "hardware | unavailable" } },
  ],
  commands: [{ command: "pnpm test --filter `web|api`", cwd: ".", source: { file: ".github/workflows/ci.yml", line: 12 }, runner: "vitest", trigger: "automatic", files: 1 }],
  unclear: [{ command: "custom test --name `a|b`", cwd: ".", source: { file: ".github/workflows/ci.yml", line: 14 }, problem: "unknown wrapper | syntax" }],
  unrelated: ["echo `build|done`"],
  warnings: ["A command `x|y` could not be matched"],
  notes: ["Assumed `if: a|b` passes"],
};

describe("Markdown report", () => {
  it("puts totals first and groups files by status and reason", () => {
    const output = render(report, "markdown");
    expect(output.indexOf("| Test files |")).toBeLessThan(output.indexOf("## Never run by CI"));
    expect(output).toContain("| 6 | 1 | 2 | 1 | 1 | 1 |");
    expect(output).toContain("### no test command lists it");
    expect(output).toContain('### script never called: "test\\|old\\`" in package.json');
    expect(output).toContain("## Unconfirmed (1)");
    expect(output).toContain("## Run in CI (1)");
    expect(output).toContain("## Ignored (1)");
  });

  it("keeps pipes and backticks in paths and commands inside safe code spans", () => {
    const output = render(report, "markdown", true);
    expect(output).toContain("`` specs/a|b`c.test.ts ``");
    expect(output).toContain("`` pnpm test --filter `web|api` ``");
    expect(output).toContain("`` custom test --name `a|b` ``");
    expect(output).toContain("unknown wrapper \\| syntax");
    expect(output).toContain('Assumed \\`if: a\\|b\\` passes');
    expect(output).toContain("Assumed unrelated to tests");
  });

  it("keeps empty sections out of the report", () => {
    const empty: Report = { ...report, files: [], summary: { runs: 0, "manual-only": 0, "never-runs": 0, unconfirmed: 0, ignored: 0 }, unclear: [], warnings: [] };
    const output = render(empty, "markdown");
    expect(output).toContain("| 0 | 0 | 0 | 0 | 0 | 0 |");
    expect(output).not.toContain("## Never run by CI");
    expect(output).not.toContain("## Warnings");
  });
});
