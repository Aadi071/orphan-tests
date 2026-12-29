#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { analyze, exitCode } from "./analyze.js";
import { FORMATS, render, type Format } from "./report.js";
import { SetupError } from "./types.js";

const HELP = `Usage: orphan-tests [folder] [options]

Reports test files that no automatic CI job runs, and why.

Options:
  -f, --format <name>  text (default), json, github or markdown
  -c, --config <file>  config file, relative to the repo root
      --verbose        also show commands, notes and assumptions
  -h, --help           show this help
  -v, --version        show the version

Exit codes:
  0  every test file runs, or is manual-only or ignored
  1  at least one test file never runs
  2  some files could not be confirmed, or the check could not finish

Listing files loads the project's test config, so only use this on projects you trust.`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      format: { type: "string", short: "f", default: "text" },
      config: { type: "string", short: "c" },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    const manifest = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    console.log((JSON.parse(manifest) as { version: string }).version);
    return 0;
  }
  if (!FORMATS.includes(values.format as Format)) throw new SetupError(`Unknown format: ${values.format}`);
  if (positionals.length > 1) throw new SetupError("Give at most one folder");
  const report = await analyze({
    dir: positionals[0] ?? process.cwd(),
    ...(values.config !== undefined && { configFile: values.config }),
  });
  console.log(render(report, values.format as Format, values.verbose));
  return exitCode(report);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const expected = error instanceof SetupError || String((error as { code?: string }).code).startsWith("ERR_PARSE_ARGS");
    console.error(`orphan-tests: ${expected ? (error as Error).message : ((error as Error).stack ?? String(error))}`);
    process.exitCode = 2;
  },
);
