import type { RunnerPlugin } from "../types.js";
import { findInstalled, removeFlags, runNode, type FlagKind } from "./shared.js";

/** Flags that only shrink one run, need a terminal, or write files. */
function dropped(flag: string): FlagKind | undefined {
  if (/^(--shard|--changedSince|--outputFile|--maxWorkers|-w|-t|--testNamePattern)$/.test(flag)) return "value";
  if (/^(--onlyChanged|-o|--lastCommit|--onlyFailures|-f|--changedFilesWithAncestor|--watch|--watchAll|--json|--updateSnapshot|-u|--runInBand|-i)$/.test(flag)) {
    return "alone";
  }
  return undefined;
}

export const jest: RunnerPlugin = {
  name: "jest",

  parse([program, ...rest], cwd) {
    if (program !== "jest" && program !== "jest-cli") return null;
    const call = { runner: "jest", cwd };
    if (rest.some((word) => /^(--version|-v|--help|-h|--clearCache|--showConfig|--listTests|--init)$/.test(word))) {
      return { ...call, args: [], runsNothing: true };
    }
    if (rest.some((word) => word.startsWith("--findRelatedTests"))) {
      return { ...call, args: [], problem: "jest --findRelatedTests picks files from a list of source files" };
    }
    return { ...call, args: removeFlags(rest, dropped) };
  },

  async listFiles({ cwd, args, env }) {
    const { bin } = findInstalled("jest", cwd);
    // Several listings can run at once, so keep each one small.
    const output = await runNode(bin, ["--listTests", "--json", "--maxWorkers=2", ...args], cwd, env);
    // A config file may print its own lines first.
    const line = output.split("\n").findLast((text) => text.startsWith("["));
    if (line === undefined) throw new Error("jest --listTests did not print a list");
    return JSON.parse(line) as string[];
  },
};
