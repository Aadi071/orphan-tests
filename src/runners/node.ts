import path from "node:path";
import type { TrackedFiles } from "../files.js";
import type { RunnerCall, RunnerPlugin } from "../types.js";
import { removeFlags, type FlagKind } from "./shared.js";

/** Flags of Node and tsx that take the next word as their value. */
const VALUE_FLAGS =
  /^(--import|-r|--require|--loader|--experimental-loader|-C|--conditions|--env-file|--env-file-if-exists|--test-(concurrency|name-pattern|skip-pattern|reporter|reporter-destination|shard|timeout|isolation|coverage-\w+)|--tsconfig)$/;

const flagKind = (flag: string): FlagKind => (VALUE_FLAGS.test(flag) ? "value" : "alone");

/** Return the --run index, or the unknown option that makes it ambiguous. */
export function nodeRunIndex(args: string[]): number | string {
  let unknown: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === "--run" || word.startsWith("--run=")) return unknown ?? i;
    if (!word.startsWith("-") || word === "-" || word === "--") break;
    const flag = word.split("=", 1)[0]!;
    if (VALUE_FLAGS.test(flag)) {
      if (!word.includes("=")) i++;
    } else {
      unknown ??= flag;
      const next = args[i + 1];
      if (!word.includes("=") && next && !next.startsWith("-")) {
        if (/\.(?:[cm]?js|ts)$/.test(next) || /(?:^|[\\/])node_modules[\\/]/.test(next)) break;
        i++;
      }
    }
  }
  return -1;
}

/** What `node --test` runs when no files are named. */
const DEFAULT_PATTERNS = ["**/*{.,-,_}test.{js,cjs,mjs,ts,cts,mts}", "**/test-*.{js,cjs,mjs,ts,cts,mts}", "**/test.{js,cjs,mjs,ts,cts,mts}", "**/test/**/*.{js,cjs,mjs,ts,cts,mts}"];

/**
 * Node's own test runner. Node cannot list its test files without running them,
 * so this follows its documented patterns against the files tracked by Git.
 */
export function nodeTest(root: string, tracked: TrackedFiles): RunnerPlugin {
  return {
    name: "node",

    parse([program, ...args], cwd): RunnerCall | null {
      if ((program !== "node" && program !== "tsx") || !args.some((word) => /^--test(=true)?$/.test(word))) return null;
      return { runner: "node", cwd, args: removeFlags(args, flagKind) };
    },

    async listFiles({ cwd, args }) {
      const found = new Set<string>();
      for (const pattern of args.length ? args : DEFAULT_PATTERNS) {
        // Naming a folder only works in some versions of Node.
        if (tracked.hasFolder(path.resolve(cwd, pattern))) throw new Error(`node --test with a folder (${pattern}) is not supported`);
        for (const file of tracked.match(pattern, cwd)) found.add(path.join(root, file));
      }
      return [...found];
    },
  };
}
