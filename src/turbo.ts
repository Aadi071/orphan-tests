import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { Package, Packages } from "./packages.js";
import { isInside, relative } from "./paths.js";
import { isUnresolved, showWord } from "./shell.js";

export interface TurboStep {
  pkg: Package;
  script: string;
  /** What the command has after `--`. */
  args: string[];
}

interface Task {
  dependsOn?: string[];
  with?: string[];
  extends?: boolean;
  /** Replaces the package script. */
  command?: unknown;
}

interface TurboFile {
  tasks: Record<string, Task>;
  extends: string[];
  futureFlags: Record<string, unknown>;
  /** Turbo 1, which calls the tasks a pipeline. */
  isOld: boolean;
}

interface Command {
  tasks: string[];
  args: string[];
  filters: string[];
  cwd: string;
  only: boolean;
}

/** The whole workspace, as one `turbo` command sees it. */
interface Workspace {
  root: Package;
  members: Package[];
  file: TurboFile;
}

const SUBCOMMAND =
  /^(bin|boundaries|clone|completion|config|daemon|devtools|docs|g|gen|generate|info|link|login|logout|ls|prune|query|scan|search|skills|telemetry|unlink)$/;
const RUNS_NOTHING = /^(--dry|--dry-run|--graph|--help|-h|--version)$/;
/** These choose tasks in ways that are not followed here. */
const NOT_SUPPORTED = /^(--scope|--since|--include-dependencies|--no-deps|--ignore|--root-turbo-json|--single-package)$/;
const TAKES_VALUE =
  /^(--cache|--cache-dir|--cache-workers|--concurrency|--env-mode|--global-deps|--output-logs|--log-order|--log-prefix|--log-file|--api|--heap|--ui|--login|--remote-cache-timeout|--team|--token|--trace|--verbosity|--profile|--anon-profile|--experimental-otel-.+)$/;

/** Follows `turbo run <task>` to the package scripts it starts, by reading `turbo.json`. */
export class Turbo {
  private files = new Map<string, TurboFile | undefined>();

  constructor(private packages: Packages) {}

  /** Returns a message if the scripts cannot be known for certain. */
  plan(line: string[], cwd: string): TurboStep[] | string {
    try {
      const command = parseCommand(line, cwd);
      return command.tasks.length ? this.steps(command) : [];
    } catch (error) {
      if (error instanceof Unknown) return error.message;
      throw error;
    }
  }

  private steps(command: Command): TurboStep[] {
    const workspace = this.workspace(command.cwd);
    const { root, members, file } = workspace;
    for (const flag of ["filterUsingTasks", "strictTaskEntrypointSelection"]) {
      if (file.futureFlags[flag]) throw new Unknown(`"${flag}" in turbo.json is not supported`);
    }

    const steps: TurboStep[] = [];
    const named = new Set(command.tasks.map((task) => splitId(task).name));
    const seen = new Set<string>();
    const visit = (pkg: Package, name: string): void => {
      const id = `${pkg.path}#${name}`;
      if (seen.has(id)) return;
      seen.add(id);
      const task = this.task(workspace, pkg, name);
      if (!task) return;
      if (task.command !== undefined) throw new Unknown(`"command" in turbo.json is not supported`);
      if (pkg.scripts[name] !== undefined) steps.push({ pkg, script: name, args: named.has(name) ? command.args : [] });
      // With `--only`, Turbo 1 still follows the tasks that were named.
      const needed = (task.dependsOn ?? []).filter((id) => !command.only || (file.isOld && named.has(splitId(id).name.replace("^", ""))));
      for (const other of [...needed, ...(task.with ?? [])]) {
        if (other.startsWith("$")) continue; // Turbo 1 listed environment variables here.
        if (other.startsWith("^")) workspaceLinks(pkg, members).forEach((dependency) => visit(dependency, other.slice(1)));
        else visitId(other, pkg);
      }
    };
    const visitId = (id: string, from: Package): void => {
      const { owner, name } = splitId(id);
      const pkg = owner === undefined ? from : owner === "//" ? root : members.find((member) => member.name === owner);
      if (!pkg) throw new Unknown(`there is no package called ${owner}`);
      visit(pkg, name);
    };

    const scope = select(command, workspace);
    // Naming `web#test` adds the package `web` for the other tasks too.
    for (const { owner } of command.tasks.map(splitId)) members.filter((pkg) => pkg.name === owner).forEach((pkg) => scope.add(pkg));
    for (const id of command.tasks) {
      const { owner, name } = splitId(id);
      if (![root, ...members].some((pkg) => this.task(workspace, pkg, name))) throw new Unknown(`turbo.json has no task called ${name}`);
      if (owner !== undefined) visitId(id, root);
      else for (const pkg of scope) visit(pkg, name);
    }
    return steps;
  }

  private workspace(cwd: string): Workspace {
    const root = this.packages.workspaceRoot(cwd) ?? this.packages.nearest(cwd);
    const file = root && this.file(root);
    if (!file) throw new Unknown("no turbo.json was found");
    return { root, members: this.packages.members(root), file };
  }

  /** The settings of one task in one package, or undefined if Turbo would not run it there. */
  private task({ root, members, file }: Workspace, pkg: Package, name: string): Task | undefined {
    if (pkg === root) return file.tasks[`//#${name}`] ?? (members.length ? undefined : file.tasks[name]);
    let task = file.tasks[`${pkg.name}#${name}`] ?? file.tasks[name];
    for (const layer of this.layers(pkg, members)) {
      const own = layer.tasks[name];
      if (!own) continue;
      if (own.extends === false) task = Object.keys(own).length > 1 ? own : undefined;
      else task = { ...task, ...own, dependsOn: merge(task?.dependsOn, own.dependsOn), with: merge(task?.with, own.with) };
    }
    return task;
  }

  /** The `turbo.json` files that change a package's tasks. Later ones win. */
  private layers(pkg: Package, members: Package[], seen = new Set<Package>()): TurboFile[] {
    const file = this.file(pkg);
    if (!file || seen.has(pkg)) return [];
    seen.add(pkg);
    const shared = file.extends.filter((name) => name !== "//").map((name) => members.find((member) => member.name === name));
    return [...shared.flatMap((other) => (other ? this.layers(other, members, seen) : [])), file];
  }

  private file(pkg: Package): TurboFile | undefined {
    if (!this.files.has(pkg.dir)) this.files.set(pkg.dir, readTurboFile(pkg.dir));
    return this.files.get(pkg.dir);
  }
}

/** The command cannot be followed. The message says why. */
class Unknown extends Error {}

function parseCommand(line: string[], start: string): Command {
  const split = line.indexOf("--");
  const own = split < 0 ? [...line] : line.slice(0, split);
  const args = split < 0 ? [] : line.slice(split + 1);
  // Yarn 1 removes the first `--`, so people write it twice.
  if (args[0] === "--") args.shift();
  const command: Command = { tasks: [], args, filters: [], cwd: start, only: false };
  const nothing: Command = { ...command, tasks: [] };

  const positional: string[] = [];
  while (own.length) {
    const word = own.shift()!;
    const [flag, inline] = word.split(/=(.*)/s) as [string, string | undefined];
    const value = (): string => {
      const text = inline ?? own.shift() ?? "";
      if (isUnresolved(text)) throw new Unknown(`${showWord(word)} is only known when CI runs`);
      return text;
    };
    if (isUnresolved(flag)) throw new Unknown(`${showWord(word)} is only known when CI runs`);
    if (!flag.startsWith("-")) positional.push(word);
    else if (RUNS_NOTHING.test(flag)) return nothing;
    else if (NOT_SUPPORTED.test(flag)) throw new Unknown(`turbo ${flag} is not supported`);
    else if (flag === "--filter" || flag === "-F") command.filters.push(value());
    else if (flag === "--cwd") command.cwd = path.resolve(start, value());
    else if (flag === "--only") command.only = true;
    else if (inline === undefined && (TAKES_VALUE.test(flag) ? !own[0]?.startsWith("-") : /^(true|false)$/.test(own[0] ?? ""))) own.shift();
  }
  if (positional[0] === "run" || positional[0] === "watch") positional.shift();
  else if (SUBCOMMAND.test(positional[0] ?? "")) return nothing;
  return { ...command, tasks: positional };
}

/** Packages chosen by the folder and `--filter`. */
function select({ filters, cwd }: Command, workspace: Workspace): Set<Package> {
  const { root, members } = workspace;
  const atRoot = relative(root.dir, cwd) === ".";
  // Inside a package Turbo only runs that package, and in another folder the packages below it.
  const own = atRoot ? undefined : members.filter((pkg) => isInside(pkg.dir, cwd)).sort((a, b) => b.dir.length - a.dir.length)[0];
  const here = atRoot ? [root, ...members] : own ? [own] : members.filter((pkg) => isInside(cwd, pkg.dir));
  if (!filters.length) return new Set(here);

  const positive = filters.filter((filter) => !filter.startsWith("!"));
  const everything = atRoot ? here : members;
  const wanted = new Set(positive.length ? positive.flatMap((filter) => pick(filter, cwd, workspace, here, own)) : everything);
  for (const filter of filters) {
    if (filter.startsWith("!")) pick(filter, cwd, workspace, here, own).forEach((pkg) => wanted.delete(pkg));
  }
  return wanted;
}

/** Packages chosen by one filter, such as `web`, `./apps/*`, `...ui` or `web^...`. */
function pick(filter: string, cwd: string, { root, members, file }: Workspace, here: Package[], own: Package | undefined): Package[] {
  const all = [root, ...members];
  const [, not, before, target, after] = /^(!?)(\.\.\.\^?)?(.*?)(\^?\.\.\.)?$/s.exec(filter)!;
  const [, chosen, range] = /^(.*?)((?:\.\.\.)?\[[^[\]]+\])?$/s.exec(target!)!;
  const [, name, folder] = /^\./.test(chosen!) ? [, "", chosen] : (/^([^{}]*)(?:\{([^{}]+(?:\{[^{}]*\}[^{}]*)*)\})?$/.exec(chosen!) ?? []);
  // Which files changed differs per commit. Over time every package is picked, so `[main]` does not narrow anything.
  // Leaving out what changed is the opposite: no package is left out every time.
  if (name === undefined || /[[\]]|^\w+:/.test(name) || (not && range)) throw new Unknown(`filter ${filter} is not supported`);

  let found = name || (folder && !(own && folder.startsWith(".."))) ? all : here;
  if (name) {
    const pattern = new RegExp(`^${name.split("*").map(escapeRegExp).join(".*")}$`);
    const named = found.filter((pkg) => pattern.test(pkg === root ? "//" : pkg.name));
    // Turbo 1 also finds `@acme/ui` as `ui`.
    found = named.length || !file.isOld ? named : found.filter((pkg) => pkg.name.split("/")[1] === name);
  }
  if (folder) {
    const match = picomatch(path.posix.normalize(folder));
    found = found.filter((pkg) => match(relative(cwd, pkg.dir)));
  }
  if (!found.length && !(not && filter.includes("*"))) throw new Unknown(`filter ${filter} matches no package`);

  const next = (pkg: Package): Package[] => workspaceLinks(pkg, members);
  // Every package counts as depending on what the root depends on, since Turbo 2.
  const shared = file.isOld ? new Set<Package>() : closure([root], next);
  const dependencies = (pkg: Package): Package[] => [...closure([pkg], next), ...shared].filter((other) => other !== pkg);
  const dependents = (pkg: Package): Package[] => all.filter((other) => other !== pkg && (shared.has(pkg) || closure([other], next).has(pkg)));
  const result = new Set(before?.endsWith("^") || after?.startsWith("^") ? [] : found);
  for (const pkg of found) {
    const users = before ? dependents(pkg) : [];
    users.forEach((other) => result.add(other));
    if (after) [pkg, ...users].flatMap(dependencies).forEach((other) => result.add(other));
  }
  return [...result];
}

/** Everything reached from these packages. */
function closure(from: Package[], next: (pkg: Package) => Package[]): Set<Package> {
  const reached = new Set<Package>();
  const queue = from.flatMap(next);
  for (let pkg = queue.pop(); pkg; pkg = queue.pop()) {
    if (reached.has(pkg)) continue;
    reached.add(pkg);
    queue.push(...next(pkg));
  }
  return reached;
}

/** The workspace packages that a package depends on. */
export function workspaceLinks(
  pkg: Package,
  members: Package[],
  explicitOnly = false,
): Package[] {
  return members.filter((other) => {
    const range = pkg.dependencies[other.name];
    return range !== undefined && other !== pkg && (explicitOnly ? isExplicitLocal(range) : isLocal(range, other.version));
  });
}

/** Plain ranges that could match a workspace package, but do not prove it is linked locally. */
export function ambiguousWorkspaceLinks(pkg: Package, members: Package[]): Package[] {
  return members.filter((other) => {
    const range = pkg.dependencies[other.name];
    return range !== undefined && other !== pkg && isAmbiguousLocal(range, other.version);
  });
}

function isExplicitLocal(range: string): boolean {
  return /^(workspace|file|link):/.test(range);
}

function isAmbiguousLocal(range: string, version: string): boolean {
  if (isExplicitLocal(range) || /^[a-z][a-z0-9+.-]*:/i.test(range)) return false;
  if (!/^[\s~^<>=*xXvV\d|.-]+(?:[-+][0-9A-Za-z.-]+)?$/.test(range)) return false;
  return isLocal(range, version);
}

/** Whether a version range means the package in this repo, and not a copy from the registry. */
function isLocal(range: string, version: string): boolean {
  if (isExplicitLocal(range)) return true;
  // `npm:ui@1.0.0` names a copy, but `npm:^1.0.0` does not.
  const plain = range.replace(/^npm:/, "");
  if (plain.includes(":") || plain.includes("@", 1)) return false;
  // The first number is enough here. Ranges such as `>=1` and `1 || 2` are assumed to match.
  const major = plain.includes("|") ? undefined : /^[\^~=v\s]*(\d+)/.exec(plain)?.[1];
  return major === undefined || major === /\d+/.exec(version)?.[0];
}

/** `web#test` is the task `test` in the package `web`. */
function splitId(id: string): { owner?: string; name: string } {
  const at = id.indexOf("#");
  return at < 0 ? { name: id } : { owner: id.slice(0, at), name: id.slice(at + 1) };
}

/** A package's own list replaces the shared one, unless it starts with `$TURBO_EXTENDS$`. */
const merge = (shared: string[] | undefined, own: string[] | undefined): string[] =>
  own ? [...(own[0] === "$TURBO_EXTENDS$" ? (shared ?? []) : []), ...own] : (shared ?? []);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function readTurboFile(dir: string): TurboFile | undefined {
  const file = ["turbo.json", "turbo.jsonc"].map((name) => path.join(dir, name)).find((name) => existsSync(name));
  if (!file) return undefined;
  try {
    const data = JSON.parse(withoutComments(readFileSync(file, "utf8"))) as Partial<TurboFile> & { pipeline?: Record<string, Task> };
    return {
      tasks: data.tasks ?? data.pipeline ?? {},
      extends: data.extends ?? [],
      futureFlags: data.futureFlags ?? {},
      isOld: !data.tasks && data.pipeline !== undefined,
    };
  } catch {
    throw new Unknown(`${path.basename(file)} could not be read`);
  }
}

/** Turns JSON with comments and trailing commas into plain JSON. */
const withoutComments = (text: string): string =>
  text
    .replace(/^\uFEFF/, "")
    .replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g, "$1")
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, "$1");
