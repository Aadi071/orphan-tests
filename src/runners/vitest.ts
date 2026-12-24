import { mkdtemp, readFile, rm } from "node:fs/promises";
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
    if (program !== "vitest") return null;
    const call = { runner: "vitest", cwd };
    if (rest.some((word) => /^(--version|-v|--help|-h|--merge-?[rR]eports(=.*)?|--clearCache)$/.test(word))) {
      return { ...call, args: [], runsNothing: true };
    }
    const verb = rest[0] ?? "";
    if (/^(list|init|bench)$/.test(verb)) return { ...call, args: [], runsNothing: true };
    if (verb === "related") return { ...call, args: [], problem: "vitest related picks files from the changes in a commit" };
    const args = /^(run|watch|dev)$/.test(verb) ? rest.slice(1) : rest;
    return { ...call, args: removeFlags(args, dropped) };
  },

  async listFiles({ cwd, args, env }) {
    const { version, bin } = findInstalled("vitest", cwd);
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
