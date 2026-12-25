import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll } from "vitest";
import { analyze } from "../src/analyze.js";
import type { Report, Status } from "../src/types.js";

// Inside this project, so that fixtures find its installed Vitest, Jest and Playwright.
// Not a dot folder, because Jest patterns skip those.
const HOME = path.resolve(import.meta.dirname, "../tmp-fixtures");
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

export type Files = Record<string, string | object>;

/** Create a small git repo. Objects are written as JSON. */
export function repo(files: Files, home = HOME): string {
  mkdirSync(home, { recursive: true });
  const dir = mkdtempSync(path.join(home, "repo-"));
  created.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["-c", "core.autocrlf=false", "add", "-A"], { cwd: dir });
  return dir;
}

export const vitestFile = 'import { test } from "vitest";\ntest("x", () => {});\n';
export const jestFile = 'test("x", () => {});\n';

/** A workflow with one job that runs these commands. */
export const workflow = (run: string | string[], on = "push"): string =>
  `on: ${on}\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n` +
  [run].flat().map((command) => `      - run: ${JSON.stringify(command)}\n`).join("");

export const CI = ".github/workflows/ci.yml";

export function statuses(report: Report): Record<string, Status> {
  return Object.fromEntries(report.files.map((file) => [file.path, file.status]));
}

export async function check(files: Files): Promise<{ report: Report; status: Record<string, Status>; dir: string }> {
  const dir = repo(files);
  const report = await analyze({ dir });
  return { report, status: statuses(report), dir };
}
