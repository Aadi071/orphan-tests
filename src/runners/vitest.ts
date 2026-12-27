import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunnerPlugin } from "../types.js";
import { findInstalled, removeFlags, runNode, type FlagKind } from "./shared.js";

/** Flags that only shrink one run, need a terminal, or write files. */
function dropped(flag: string): FlagKind | undefined {
  if (flag === "--changed") return "optional";
  if (/^(--shard|--reporter|--outputFile(\..+)?|-t|--testNamePattern|--fsModuleCachePath)$/.test(flag)) return "value";
  if (/^(--coverage(\.(enabled|all|clean|skipFull))?|--run|--watch|-w|--ui|--open|--update|-u|--passWithNoTests|--fsModuleCache)$/.test(flag)) return "alone";
  if (/^--coverage\./.test(flag)) return "value";
  return undefined;
}

export const vitest: RunnerPlugin = {
  name: "vitest",

  parse([program, ...rest], cwd) {
    const viaVp = program === "vp" && rest[0] === "test";
    if (program !== "vitest" && !viaVp) return null;
    if (viaVp) rest.shift();
    const call = { runner: "vitest", cwd, ...(viaVp ? { resolveFrom: "vite-plus" } : {}) };
    if (rest.some((word) => /^(--version|-v|--help|-h|--merge-?[rR]eports(=.*)?|--clearCache)$/.test(word))) {
      return { ...call, args: [], runsNothing: true };
    }
    const verb = rest[0] ?? "";
    // Vite+ can recognize a subcommand after flags. Passing it to "list" as a file filter
    // could hide tests, and an option value can look just like a subcommand.
    if (viaVp && verb.startsWith("-") && rest.some((word) => /^(run|watch|list|related|bench|doctor|complete)$/.test(word))) {
      return { ...call, args: [], problem: "vp test may have a subcommand after its options" };
    }
    if (viaVp && verb === "doctor") return { ...call, args: [], problem: "vitest doctor can run tests while diagnosing the suite" };
    if (viaVp && verb === "complete") return { ...call, args: [], runsNothing: true };
    if (/^(list|init|bench)$/.test(verb)) return { ...call, args: [], runsNothing: true };
    if (verb === "related") return { ...call, args: [], problem: "vitest related picks files from the changes in a commit" };
    const args = /^(run|watch|dev)$/.test(verb) ? rest.slice(1) : rest;
    return { ...call, args: removeFlags(args, dropped) };
  },

  async listFiles({ cwd, args, env, resolveFrom }) {
    // vp test prefers the Vitest bundled with Vite+ but loads config from the project's cwd.
    const start = resolveFrom
      ? path.dirname(createRequire(path.join(cwd, "package.json")).resolve(`${resolveFrom}/package.json`))
      : cwd;
    const { version, bin } = findInstalled("vitest", start);
    const [major = 0, minor = 0] = version.split(".").map(Number);
    // Older versions do not know --filesOnly, and the oldest would start the tests.
    if (major < 2 || (major === 2 && minor < 1)) throw new Error(`needs Vitest 2.1 or newer, found ${version}`);
    const folder = await mkdtemp(path.join(tmpdir(), "orphan-tests-"));
    try {
      const output = path.join(folder, "files.json");
      // Vitest 5 creates a cache in the project's node_modules unless told otherwise.
      const noCache = major >= 5 ? ["--no-fsModuleCache", `--fsModuleCachePath=${path.join(folder, "cache")}`] : [];
      await runNode(bin, ["list", "--filesOnly", `--json=${output}`, ...noCache, ...args], cwd, env);
      const entries = JSON.parse(await readFile(output, "utf8")) as { file: string }[];
      return [...new Set(entries.map((entry) => path.resolve(cwd, entry.file)))];
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  },
};
