import path from "node:path";
import type { RunnerPlugin } from "../types.js";
import { findInstalled, removeFlags, runNode, type FlagKind } from "./shared.js";

/** Flags that only affect reporting, execution, or watching during a run. */
function dropped(flag: string): FlagKind | undefined {
  if (/^(--reporter|-R|--reporter-option|-O|--grep|-g|--fgrep|-f|--timeout|-t|--slow|-s|--retries|--jobs|-j|--ui|-u|--node-option)$/.test(flag)) {
    return "value";
  }
  if (/^(--watch|-w|--bail|-b|--invert|-i|--forbid-only|--forbid-pending|--parallel|-p|--exit|--no-colors|--color|--colors|--check-leaks|--inline-diffs|--diff|--full-trace|--delay|--dry-run)$/.test(flag)) {
    return "alone";
  }
  return undefined;
}

const COLLECT_SCRIPT = `
const path = require("node:path");
const { existsSync } = require("node:fs");
function loadCli(name) {
  const file = path.join(process.argv[1], "lib/cli", name);
  return require(existsSync(file + ".cjs") ? file + ".cjs" : file);
}
const { loadOptions } = loadCli("options");
const collectFiles = loadCli("collect-files");
const argv = JSON.parse(process.argv[2]);
const opts = loadOptions(argv);
const result = collectFiles({
  ...opts,
  spec: opts._.length ? opts._ : ["test"],
  ignore: opts.ignore || [],
  file: opts.file || [],
});
const files = Array.isArray(result) ? result : result.files;
process.stdout.write(JSON.stringify(files.map((f) => path.resolve(f))));
`;

export const mocha: RunnerPlugin = {
  name: "mocha",

  parse([program, ...rest], cwd) {
    if (program !== "mocha" && program !== "_mocha") return null;
    const call = { runner: "mocha", cwd };
    if (rest.some((word) => /^(--version|-V|--help|-h|--list-interfaces|--list-reporters)$/.test(word))) {
      return { ...call, args: [], runsNothing: true };
    }
    const dryRun = rest.indexOf("--dry-run");
    if (dryRun >= 0 && rest[dryRun + 1] !== "false" && !rest.some((word) => /^--(no-dry-run|dry-run=.*)$/.test(word))) {
      return { ...call, args: [], runsNothing: true };
    }
    return { ...call, args: removeFlags(rest, dropped) };
  },

  async listFiles({ cwd, args, env }) {
    const { bin } = findInstalled("mocha", cwd);
    const packageDir = path.resolve(path.dirname(bin), "..");
    const output = await runNode(
      "-e",
      [COLLECT_SCRIPT, packageDir, JSON.stringify(args)],
      cwd,
      env,
    );
    const line = output.split("\n").findLast((text) => text.startsWith("["));
    if (line === undefined) throw new Error("mocha did not return a file list");
    return (JSON.parse(line) as string[]).map((file) => path.resolve(cwd, file));
  },
};
