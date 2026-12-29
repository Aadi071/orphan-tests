import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { realpath } from "./paths.js";
import { SetupError } from "./types.js";

const git = (cwd: string, args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

export function repoRoot(dir: string): string {
  try {
    return realpath(git(dir, ["rev-parse", "--show-toplevel"]).trim());
  } catch {
    throw new SetupError(`Not a git repository: ${dir}`);
  }
}

export const trackedFiles = (root: string): string[] => [
  ...new Set(git(root, ["ls-files", "-z"]).split("\0").filter(Boolean)),
];

const SCRIPT = /\.[cm]?[jt]sx?$/;
const DECLARATION = /\.d\.([\w-]+\.)?[cm]?ts$/;
const TEST_NAME = /(?:\.(test|spec)\.([\w-]+\.)*[cm]?[jt]sx?|[-_]test\.[cm]?[jt]s)$/;
const TEST_FOLDER = /(^|\/)__tests__\//;
const FIXTURE_FOLDER = /(^|\/)(fixtures?|__fixtures__|__snapshots__|node_modules)\//;
const BUILD_FOLDERS = new Set(["dist", "build", "out", "coverage", ".next", ".output"]);

/**
 * `test(`, `it.each(`, `describe<T>(`, but not `/x/.test(`, `function test(`,
 * or a method called `test() {`.
 */
const TEST_CALL = /(?<![\w$.]|function\s+)(?!\w+\([^()]*\)\s*(?::[^{\n]*)?\{)(test|it|describe)(\.\w+)*(<[^()\n]*>)?[(`]/;

export const inFixtureFolder = (file: string): boolean => FIXTURE_FOLDER.test(file);

/** `src/build/` is usually source code about building, so only folders outside `src` count. */
function inBuildFolder(file: string): boolean {
  for (const folder of file.split("/").slice(0, -1)) {
    if (folder === "src") return false;
    if (BUILD_FOLDERS.has(folder)) return true;
  }
  return false;
}

/** Fixtures, snapshots and build output are never reported. */
export const isExcluded = (file: string): boolean => inFixtureFolder(file) || inBuildFolder(file);

export const callsTest = (text: string): boolean => TEST_CALL.test(text);

/** Test files in the repo, relative to the root. Files matching `extra` skip the content check. */
export function findCandidates(root: string, files: string[], extra: string[] = []): string[] {
  const isExtra = extra.length ? picomatch(extra, { dot: true }) : () => false;
  return files.filter((file) => {
    if (isExcluded(file)) return false;
    const wanted = isExtra(file);
    if (!wanted) {
      if (!SCRIPT.test(file) || DECLARATION.test(file)) return false;
      if (!TEST_NAME.test(file) && !TEST_FOLDER.test(file)) return false;
    }
    try {
      const text = readFileSync(path.join(root, file), "utf8");
      return wanted || callsTest(text);
    } catch {
      return false; // Tracked, but deleted from the working folder.
    }
  });
}
