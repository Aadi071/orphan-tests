import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunnerCall, RunnerPlugin } from "../types.js";
import { findInstalled, runNode, type Installed } from "./shared.js";

/** Options that decide which files are included. */
const KEPT_VALUE = /^(-c|--config|-g|--grep|-G|--grep-invert|--tsconfig|--test-list|--test-list-invert)$/;
const KEPT_ALONE = /^(--no-deps|--forbid-only)$/;
/** Options that only shrink one run, need a terminal, change how tests run, or write files. */
const DROPPED_VALUE =
  /^(--shard|--reporter|--add-reporter|--output|-j|--workers|--retries|--timeout|--global-timeout|--max-failures|--repeat-each|--trace|--browser|--last-failed-file|--ui-host|--ui-port|--update-source-method|--run-agents)$/;
const DROPPED_ALONE = /^(--headed|--quiet|-x|--fully-parallel|--fail-on-flaky-tests|--ignore-snapshots|--pass-with-no-tests|--last-failed|--ui|-j\d+%?)$/;
/** These take the next word as their value, unless it is another option. */
const DROPPED_OPTIONAL = /^(--only-changed|--shuffle)$/;
/** These take the next word only if it is one of their modes. Older versions have no modes. */
const DROPPED_MODES: Record<string, RegExp> = {
  "--debug": /^(inspector|cli)$/,
  "-u": /^(all|changed|missing|none)$/,
  "--update-snapshots": /^(all|changed|missing|none)$/,
};

/** Any of these can provide the `playwright` program. */
const PACKAGES = ["@playwright/test", "playwright", ...["react", "vue", "svelte"].map((name) => `@playwright/experimental-ct-${name}`)];

/**
 * Sorts the words into file filters and options. `--project` takes every word up to the next option,
 * so removing an option between them would turn a file filter into a project name.
 * Returns the name of an option that is not known, because the word after it could be its value.
 */
function readArgs(words: string[]): string[] | string {
  const filters: string[] = [];
  const options: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    // Versions differ in what they do with the words after `--`, so those stay as they are.
    if (word === "--") return [...filters, ...options, ...words.slice(i)];
    if (!word.startsWith("-")) {
      filters.push(word);
      continue;
    }
    const inline = word.startsWith("--") && word.includes("=");
    const flag = inline ? word.slice(0, word.indexOf("=")) : word;
    const following = words[i + 1];
    const hasFollowing = !inline && following !== undefined;
    if (flag === "--project") {
      if (inline) options.push(word);
      else while (words[i + 1] !== undefined && !words[i + 1]!.startsWith("-")) options.push(`--project=${words[++i]}`);
    } else if (KEPT_VALUE.test(flag)) {
      options.push(word);
      if (hasFollowing) options.push(words[++i]!);
    } else if (KEPT_ALONE.test(flag)) options.push(word);
    else if (DROPPED_VALUE.test(flag)) {
      if (hasFollowing) i++;
    } else if (DROPPED_OPTIONAL.test(flag)) {
      if (hasFollowing && !following.startsWith("-")) i++;
    } else if (DROPPED_MODES[flag]) {
      if (hasFollowing && DROPPED_MODES[flag].test(following)) i++;
    } else if (!DROPPED_ALONE.test(flag)) return flag;
  }
  return [...filters, ...options];
}

/** End-to-end tests often have their own install, so a missing one only makes this command unclear. */
function findPlaywright(cwd: string): Installed {
  try {
    return findInstalled("playwright", cwd, PACKAGES);
  } catch (error) {
    throw new Error((error as Error).message);
  }
}

interface JsonReport {
  config: { rootDir: string };
  suites: { file: string }[];
  errors: { message?: string }[];
}

export const playwright: RunnerPlugin = {
  name: "playwright",

  parse([program, verb = "", ...rest], cwd): RunnerCall | null {
    if (program !== "playwright") return null;
    const call = { runner: "playwright", cwd, args: [] };
    if (verb !== "test") {
      // `install`, `show-report`, `--version` and so on.
      return /^[a-z-]*$/.test(verb) ? { ...call, runsNothing: true } : { ...call, problem: "the playwright command is only known when CI runs" };
    }
    const end = rest.indexOf("--");
    if (rest.slice(0, end < 0 ? undefined : end).some((word) => /^(--list|--help|-h)$/.test(word))) return { ...call, runsNothing: true };
    const args = readArgs(rest);
    return typeof args === "string" ? { ...call, problem: `playwright option ${args} is not known` } : { ...call, args };
  },

  /** Listing loads the config and the test files, but starts no web server, global setup or test. */
  async listFiles({ cwd, args, env }) {
    const { version, bin } = findPlaywright(cwd);
    const [major = 0, minor = 0] = version.split(".").map(Number);
    if (major < 1 || (major === 1 && minor < 30)) throw new Error(`needs Playwright 1.30 or newer, found ${version}`);
    const folder = await mkdtemp(path.join(tmpdir(), "orphan-tests-"));
    try {
      // Configs and test files may print lines of their own, so the list goes to a file.
      const output = path.join(folder, "files.json");
      const target = { PLAYWRIGHT_JSON_OUTPUT_FILE: output, PLAYWRIGHT_JSON_OUTPUT_NAME: output };
      const flags = ["--list", "--reporter=json", "--pass-with-no-tests"];
      const failure = await runNode(bin, ["test", ...flags, ...args], cwd, { ...env, ...target }).then(
        () => undefined,
        (error: Error) => error,
      );
      const report = existsSync(output) ? (JSON.parse(await readFile(output, "utf8")) as JsonReport) : undefined;
      const message = report?.errors[0]?.message?.split("\n")[0];
      if (failure || message || !report) throw new Error(message ?? failure?.message ?? "playwright test --list did not write a list");
      return [...new Set(report.suites.map(({ file }) => path.resolve(report.config.rootDir, file)))];
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  },
};
