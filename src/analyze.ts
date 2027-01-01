import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import picomatch from "picomatch";
import { findCandidates, isExcluded, repoRoot, trackedFiles } from "./candidates.js";
import { githubActions } from "./ci/github.js";
import { CONFIG_NAME, loadConfig } from "./config.js";
import { TrackedFiles } from "./files.js";
import { Packages, type Package } from "./packages.js";
import { pathKey, relative } from "./paths.js";
import { Resolver, scriptId, type Resolved } from "./resolve.js";
import { bunTest } from "./runners/bun.js";
import { jest } from "./runners/jest.js";
import { mocha } from "./runners/mocha.js";
import { nodeTest } from "./runners/node.js";
import { playwright } from "./runners/playwright.js";
import { vitest } from "./runners/vitest.js";
import {
  SetupError,
  type CiCommand,
  type Config,
  type FileResult,
  type Plugin,
  type Reason,
  type Report,
  type RunnerCall,
  type RunnerPlugin,
  type Source,
  type Status,
} from "./types.js";

export interface Options {
  /** Any folder inside the repo. */
  dir: string;
  configFile?: string;
  plugins?: Plugin[];
}

const OTHER_CI = /^(\.gitlab-ci\.ya?ml|\.circleci\/config\.yml|azure-pipelines\.ya?ml|Jenkinsfile|\.travis\.yml|bitbucket-pipelines\.yml|\.buildkite\/.+)$/;
const PARALLEL = 4;
const MAX_COMMANDS = 10;

interface Listing {
  call: RunnerCall;
  command: string;
  sources: Source[];
  automatic: boolean;
  files: Set<string>;
}

interface Unclear {
  command: string;
  /** Absolute. */
  cwd: string;
  problem: string;
  source: Source;
  automatic: boolean;
}

export async function analyze(options: Options): Promise<Report> {
  const root = repoRoot(options.dir);
  const config = loadConfig(root, options.configFile);
  const plugins = [...(options.plugins ?? []), ...(await loadPlugins(root, config.plugins))];
  const ci = [...plugins.flatMap((plugin) => plugin.ci ?? []), githubActions];

  const tracked = trackedFiles(root);
  const index = new TrackedFiles(root, tracked);
  const runners = [...plugins.flatMap((plugin) => plugin.runners ?? []), vitest, jest, mocha, playwright, nodeTest(root, index), bunTest(root, index)];
  const packages = new Packages(root, tracked);
  const resolver = new Resolver(root, packages, runners, index);
  const warnings: string[] = [];
  const notes = new Set<string>();

  const commands = (await Promise.all(ci.map((plugin) => plugin.collect({ root, trackedFiles: tracked })))).flat();
  const other = tracked.find((file) => OTHER_CI.test(file));
  if (other && !plugins.some((plugin) => plugin.ci?.length)) {
    if (!commands.length && !config.commands.length) throw new SetupError(`Only GitHub Actions is supported, and this repo uses ${other}`);
    warnings.push(`${other} was not read, because only GitHub Actions is supported`);
  } else if (!commands.length && !config.commands.length) {
    warnings.push("No CI workflow was found, so nothing runs automatically");
  }
  commands.push(...configCommands(root, config));

  // Follow every CI command down to the test runners it starts.
  const listings = new Map<string, Listing>();
  let unclear: Unclear[] = [];
  const unrelated = new Set<string>();
  const calledScripts = new Set<string>();
  const resolvedBefore = new Map<string, Resolved>();
  for (const command of dedupe(commands)) {
    if (command.trigger === "never") continue;
    const { source } = command;
    const isAutomatic = command.trigger === "automatic";
    if (command.problem) {
      unclear.push({ command: command.run, cwd: command.cwd, problem: command.problem, source, automatic: isAutomatic });
      continue;
    }
    const { env, shell, cwdUnknown } = command;
    // The same step often appears in many jobs and matrix entries.
    const same = JSON.stringify([command.run, command.cwd, env, shell, cwdUnknown]);
    let resolved = resolvedBefore.get(same);
    if (!resolved) {
      resolved = resolver.resolve(command.run, command.cwd, {
        ...(env && { env }),
        ...(shell && { shell }),
        ...(cwdUnknown && { cwdUnknown }),
      });
      resolvedBefore.set(same, resolved);
    }
    resolved.unrelated.forEach((text) => unrelated.add(text));
    resolved.scripts.forEach((id) => calledScripts.add(id));
    unclear.push(...resolved.unclear.map((item) => ({ ...item, source, automatic: isAutomatic })));
    for (const { call, command: text } of resolved.calls) {
      const key = callKey(call);
      const listing = listings.get(key) ?? { call, command: text, sources: [], automatic: false, files: new Set<string>() };
      listing.sources.push(source);
      listing.automatic ||= isAutomatic;
      listings.set(key, listing);
      if (command.condition) {
        notes.add(`${showSource(source)} has the condition "${command.condition}", which was assumed to be true`);
      }
    }
  }
  unclear = clearReplaced(withoutRepeats(unclear), config, warnings);

  // Ask each runner for its list.
  const lister = new Lister(runners);
  await pool([...listings.values()], async (listing) => {
    try {
      listing.files = await lister.list(listing.call);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      const folderExists = existsSync(listing.call.cwd);
      unclear.push({
        command: listing.command,
        cwd: folderExists ? listing.call.cwd : root,
        problem: folderExists ? `could not list its files: ${(error as Error).message}` : "its folder does not exist",
        source: listing.sources[0]!,
        automatic: listing.automatic,
      });
      listings.delete(callKey(listing.call));
    }
  });
  for (const { files, command, sources } of listings.values()) {
    if (!files.size) warnings.push(`"${command}" (${showSource(sources[0]!)}) matches no test files`);
  }

  // Compare.
  const automatic = new Set<string>();
  const manual = new Map<string, Set<string>>();
  for (const listing of listings.values()) {
    for (const file of listing.files) {
      if (listing.automatic) automatic.add(file);
      else {
        const workflows = manual.get(file) ?? new Set();
        listing.sources.forEach((source) => workflows.add(source.file));
        manual.set(file, workflows);
      }
    }
  }
  // A file that a runner lists is a test file, whatever its name is.
  const named = new Set(findCandidates(root, tracked, config.candidates));
  const listed = (file: string): boolean => {
    const key = pathKey(path.join(root, file));
    return automatic.has(key) || manual.has(key);
  };
  const candidates = tracked.filter((file) => named.has(file) || (!isExcluded(file) && listed(file)));
  const doubtsAbout = doubtFinder(unclear);
  const ignoredBy = ignoreMatcher(config, tracked, warnings);
  const results = candidates.map((file): FileResult => {
    const absolute = path.join(root, file);
    const key = pathKey(absolute);
    const ignored = ignoredBy(file);
    if (ignored !== undefined) return result(file, "ignored", { code: "ignored-by-config", text: ignored });
    if (automatic.has(key)) return { path: file, status: "runs" };
    const workflows = manual.get(key);
    // For a file that a manual workflow runs, only an automatic command could change the answer.
    const doubts = doubtsAbout(absolute, !workflows);
    if (doubts.length) return result(file, "unconfirmed", { code: "unclear-command", commands: doubts });
    if (workflows) return result(file, "manual-only", { code: "only-manual-workflow", workflows: [...workflows] });
    return result(file, "never-runs", { code: "no-command-lists-it" });
  });
  await explain(results, root, packages, resolver, lister, calledScripts, notes);

  const summary: Record<Status, number> = { runs: 0, "manual-only": 0, "never-runs": 0, unconfirmed: 0, ignored: 0 };
  for (const { status } of results) summary[status]++;
  return {
    version: 1,
    summary,
    files: results,
    commands: [...listings.values()].map(({ call, command, sources, automatic: auto, files }) => ({
      command,
      cwd: relative(root, call.cwd),
      source: sources[0]!,
      runner: call.runner,
      trigger: auto ? "automatic" : "manual",
      files: files.size,
    })),
    unclear: unclear.map(({ command, cwd, source, problem }) => ({ command, cwd: relative(root, cwd), source, problem })),
    unrelated: [...unrelated].sort(),
    warnings,
    notes: [...notes],
  };
}

/** 0: nothing found. 1: at least one file never runs. 2: some files could not be confirmed. */
export const exitCode = (report: Report): 0 | 1 | 2 =>
  report.summary["never-runs"] ? 1 : report.summary.unconfirmed ? 2 : 0;

const result = (file: string, status: Status, reason: Reason): FileResult => ({ path: file, status, reason });

export const showSource = (source: Source): string =>
  source.file + (source.line ? `:${source.line}` : "") + (source.label ? `, ${source.label}` : "");

const callKey = ({ runner, resolveFrom, cwd, args, env }: RunnerCall): string =>
  JSON.stringify([runner, resolveFrom, cwd, args, Object.entries(env ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))]);

function dedupe(commands: CiCommand[]): CiCommand[] {
  return [...new Map(commands.map((command) => [JSON.stringify(command), command])).values()];
}

function withoutRepeats(unclear: Unclear[]): Unclear[] {
  const first = new Map<string, Unclear>();
  for (const item of unclear) {
    const key = JSON.stringify([item.command, item.cwd, item.problem]);
    const known = first.get(key);
    if (known) known.automatic ||= item.automatic;
    else first.set(key, { ...item });
  }
  return [...first.values()];
}

/** Finds the unclear commands that may run a file: those in its folder or a folder above it. */
function doubtFinder(unclear: Unclear[]): (file: string, includeManual: boolean) => string[] {
  const byFolder = new Map<string, Unclear[]>();
  for (const item of unclear) {
    const key = pathKey(item.cwd);
    byFolder.set(key, [...(byFolder.get(key) ?? []), item]);
  }
  const known = new Map<string, string[]>();
  return (file, includeManual) => {
    const start = path.dirname(file);
    const key = `${start}\0${includeManual}`;
    let commands = known.get(key);
    if (!commands) {
      const found = new Set<string>();
      for (let dir = start; ; dir = path.dirname(dir)) {
        const folder = pathKey(dir);
        for (const item of byFolder.get(folder) ?? []) {
          if (item.automatic || includeManual) found.add(item.command);
        }
        if (path.dirname(dir) === dir) break;
      }
      commands = [...found].slice(0, MAX_COMMANDS);
      known.set(key, commands);
    }
    return commands;
  };
}

/** Lists files once per distinct call. */
class Lister {
  private known = new Map<string, Promise<Set<string>>>();
  constructor(private runners: RunnerPlugin[]) {}

  list(call: RunnerCall): Promise<Set<string>> {
    const key = callKey(call);
    let files = this.known.get(key);
    if (!files) {
      const runner = this.runners.find(({ name }) => name === call.runner);
      if (!runner) throw new SetupError(`A plugin returned a call for an unknown runner: ${call.runner}`);
      files = (async () => {
        if (!existsSync(call.cwd)) throw new Error("folder does not exist");
        return new Set((await runner.listFiles(call)).map(pathKey));
      })();
      this.known.set(key, files);
    }
    return files;
  }
}

async function pool<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

/** Look for a script that would have run each file, had CI called it. */
async function explain(
  results: FileResult[],
  root: string,
  packages: Packages,
  resolver: Resolver,
  lister: Lister,
  called: Set<string>,
  notes: Set<string>,
): Promise<void> {
  const open = new Map(
    results.filter(({ status }) => status === "never-runs").map((file) => [pathKey(path.join(root, file.path)), file]),
  );
  if (!open.size) return;
  const scripts: { pkg: Package; name: string; resolved: Resolved; files: Set<string> }[] = [];
  for (const pkg of packages.all) {
    for (const name of Object.keys(pkg.scripts)) {
      if (called.has(scriptId(pkg, name))) continue;
      const resolved = resolver.resolveScript(pkg, name);
      if (resolved.calls.length) scripts.push({ pkg, name, resolved, files: new Set() });
    }
  }
  await pool(scripts, async (script) => {
    for (const { call } of script.resolved.calls) {
      try {
        (await lister.list(call)).forEach((file) => script.files.add(file));
      } catch (error) {
        notes.add(`Script "${script.name}" in ${script.pkg.path} could not be checked: ${(error as Error).message}`);
      }
    }
  });
  // Prefer the most specific script: the one that reaches the fewest files.
  scripts.sort((a, b) => a.files.size - b.files.size || a.resolved.scripts.size - b.resolved.scripts.size);
  for (const [key, file] of open) {
    const script = scripts.find(({ files }) => files.has(key));
    if (script) file.reason = { code: "script-never-called", package: script.pkg.path, script: script.name };
  }
}

function configCommands(root: string, config: Config): CiCommand[] {
  return config.commands.flatMap(({ cwd, run }) =>
    run === undefined ? [] : [{ run, cwd: path.resolve(root, cwd), trigger: "automatic" as const, source: { file: CONFIG_NAME } }],
  );
}

/** Drop unclear commands that the user has explained with `replaces`. */
function clearReplaced(unclear: Unclear[], config: Config, warnings: string[]): Unclear[] {
  const tidy = (text: string): string => text.trim().replace(/\s+/g, " ");
  const replaced = config.commands.flatMap(({ replaces }) => (replaces === undefined ? [] : [tidy(replaces)]));
  const used = new Set<string>();
  const left = unclear.filter(({ command }) => {
    const match = replaced.find((text) => tidy(command) === text);
    if (match !== undefined) used.add(match);
    return match === undefined;
  });
  for (const text of replaced) {
    if (!used.has(text)) warnings.push(`"replaces": "${text}" in the config matches no unclear CI command`);
  }
  return left;
}

function ignoreMatcher(config: Config, tracked: string[], warnings: string[]): (file: string) => string | undefined {
  const rules = config.ignore.map(({ path: pattern, reason }) => {
    const match = picomatch(pattern.replace(/^\.\//, ""), { dot: true });
    if (!tracked.some((file) => match(file))) warnings.push(`Ignore entry "${pattern}" matches no file and can be removed`);
    return { match, reason };
  });
  return (file) => rules.find(({ match }) => match(file))?.reason;
}

async function loadPlugins(root: string, names: string[]): Promise<Plugin[]> {
  const require = createRequire(path.join(root, "package.json"));
  return Promise.all(
    names.map(async (name) => {
      try {
        const file = name.startsWith(".") ? path.resolve(root, name) : require.resolve(name);
        const module = (await import(pathToFileURL(file).href)) as { default?: Plugin };
        if (!module.default?.runners && !module.default?.ci) throw new Error('its default export needs "runners" or "ci"');
        return module.default;
      } catch (error) {
        throw new SetupError(`Plugin ${name} could not be loaded: ${(error as Error).message}`);
      }
    }),
  );
}
