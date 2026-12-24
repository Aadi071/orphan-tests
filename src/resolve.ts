import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { Package, Packages } from "./packages.js";
import { evaluate, isUnresolved, markExpressions, parseShell, showWord, textWord, type ShellItem } from "./shell.js";
import type { RunnerCall, RunnerPlugin } from "./types.js";

export interface Resolved {
  calls: { call: RunnerCall; command: string }[];
  unclear: { command: string; cwd: string; problem: string }[];
  unrelated: Set<string>;
  /** Package scripts that were reached, as `folder#script`. */
  scripts: Set<string>;
}

export const scriptId = (pkg: Package, name: string): string => `${pkg.path}#${name}`;

type Env = Record<string, string>;
interface State {
  cwd: string;
  env: Env;
  cwdUnknown?: boolean;
}

const words = (text: string): Set<string> => new Set(text.trim().split(/\s+/));

/** Programs that do not run JavaScript tests, whatever their arguments are. */
const HARMLESS = words(`
  [ [[ : . alias apk apt apt-get awk aws az base64 basename bc break brew cargo cat chmod chown choco clang cmake cmp
  codecov command continue corepack cp curl cut date dd declare df diff dig dirname dnf dotnet du echo eslint exit export false
  file find firebase fly gcloud gem gh git go gpg gradle grep gunzip gzip head helm hostname id java jq kill kubectl
  ln local ls lsof md5sum mkdir mv mvn nc netstat node-gyp nproc openssl oxlint oxfmt biome patch pgrep pip pip3 pipx pkill
  prettier printenv printf prisma ps pwd pytest read readlink realpath return rm rmdir rsync ruby ruff rustc rustup sed seq
  set sha256sum shasum shellcheck shift shopt sleep sort source ssh stat strip sudo-apt sum sysctl systemctl tail tar tee
  terraform test touch tr trap tree true tsc tsup typeset ulimit umask uname uniq unset unzip uv uvx vercel wait wc wget
  where which whoami wrangler xz yamllint yes yq zip changeset semantic-release size-limit knip publint attw madge dpdm
  license-checker cspell markdownlint stylelint commitlint lint-staged husky typedoc flow vite rollup esbuild webpack swc rimraf
  orphan-tests mkdirp copyfiles cpx shx del-cli wait-on actionlint zizmor rg popd typos lychee pkg-pr-new nuxi sort-package-json ncu`);

/** Test tools without a runner plugin. */
const OTHER_RUNNERS = words(`playwright cypress mocha ava tap jasmine karma wtr web-test-runner wdio testcafe nightwatch qunit
  uvu tape borp poku react-scripts craco detox storybook-test test-storybook stryker cucumber-js ng lage lerna turbo nx
  wireit moon rush just task make bazel bazelisk earthly act docker docker-compose podman mise`);

const TASK_RUNNERS = words("turbo nx lerna lage make just task rush moon wireit ng");
const SAFE_TASK = /^(build|lint|format|fmt|type-?check|types|clean|dev|start|docs?|compile|codegen|generate|install|deploy|publish|release|prepare|login|link|prune|version|changed|ls|list|show|reset|daemon|telemetry)([:_-](?!.*test).*)?$/i;

const PM_COMMANDS = words(`install i ci clean-install ic install-clean add remove rm uninstall un update up upgrade audit publish pack config cache version link
  unlink login logout whoami view info show ls list outdated prune rebuild dedupe store fetch import setup set env root bin help
  init create why deploy patch approve-builds pkg access dist-tag owner search token fund doctor plugin plugins global policies
  autoclean npm constraints unplug import-package`);

const DENO_SAFE = words("fmt lint check publish cache info install doc compile bundle upgrade types coverage add remove outdated --version");
const VITE_PLUS_SAFE = words("fmt lint check build dev pack preview install add remove update env --version");

const MENTIONS_TESTS = /vitest|jest|playwright|cypress|mocha|\btests?\b|node\s+--test/i;
const STARTS_COMMANDS = /\b(npm|pnpm|yarn|npx|bunx?|turbo|nx)\b.*\b(run|exec|t|test\S*)\b/;
const INNER_RUNNER = /\b(vitest|jest|playwright)\b|\b(npm|pnpm|yarn)\s+(run\s+)?t(est)?\b/;

export class Resolver {
  constructor(
    private root: string,
    private packages: Packages,
    private runners: RunnerPlugin[],
  ) {}

  /** Follow shell text down to the runner commands it starts. */
  resolve(run: string, cwd: string, env: Env = {}, cwdUnknown = false): Resolved {
    const out: Resolved = { calls: [], unclear: [], unrelated: new Set(), scripts: new Set() };
    const marked = Object.fromEntries(Object.entries(env).map(([key, value]) => [key, markExpressions(value)]));
    this.items(parseShell(run), { cwd, env: marked, cwdUnknown }, [], out);
    return out;
  }

  resolveScript(pkg: Package, name: string): Resolved {
    const out: Resolved = { calls: [], unclear: [], unrelated: new Set(), scripts: new Set() };
    this.script(pkg, name, [], { cwd: pkg.dir, env: {} }, [], out);
    return out;
  }

  private items(items: ShellItem[], start: State, stack: string[], out: Resolved): void {
    let state: State = { ...start, env: { ...start.env } };
    const saved: State[] = [];
    const pushed: State[] = [];
    for (const item of items) {
      if (item.type === "open") saved.push({ ...state, env: { ...state.env } });
      else if (item.type === "close") state = saved.pop() ?? state;
      else {
        const line = item.words.flatMap((word) => evaluate(word, state.env));
        const name = line[0];
        if (name === "cd" || name === "pushd" || name === "Set-Location") {
          if (name === "pushd") pushed.push(state);
          const target = line.slice(1).find((word) => !word.startsWith("-")) ?? ".";
          state = isUnresolved(target)
            ? { ...state, cwdUnknown: true }
            : { ...state, cwd: path.resolve(state.cwd, target) };
        } else if (name === "popd") {
          state = { ...(pushed.pop() ?? state), env: state.env };
        } else if (name === "export") {
          Object.assign(state.env, assignments(line.slice(1)).env);
        } else {
          const { env, rest } = assignments(line);
          if (rest.length) this.command(rest, { ...state, env: { ...state.env, ...env } }, stack, out);
          else Object.assign(state.env, env);
        }
      }
    }
  }

  private command(line: string[], state: State, stack: string[], out: Resolved): void {
    const full = showWord(line.join(" "));
    const unclear = (problem: string): void => {
      out.unclear.push({ command: full, cwd: state.cwdUnknown ? this.root : state.cwd, problem });
    };
    const next = (rest: string[], change: Partial<State> = {}): void => {
      const { env, rest: command } = assignments(rest);
      if (command.length) this.command(command, { ...state, ...change, env: { ...state.env, ...env } }, stack, out);
    };
    const first = line[0]!;
    const args = line.slice(1);

    if (isUnresolved(first)) return unclear("the program name is only known when CI runs");
    if (line.some((word) => isUnresolved(word) && INNER_RUNNER.test(word))) return unclear("a test command is nested inside $(...)");
    const name = programName(first);

    // Wrappers: the real command comes later on the line.
    switch (name) {
      case "cross-env":
      case "cross-env-shell":
      case "env":
        return next(dropFlags(args));
      case "sudo":
      case "exec":
      case "nohup":
      case "xvfb-run":
      case "nice":
      case "time":
      case "c8":
      case "nyc":
      case "dotenvx":
      case "stdbuf":
        return next(dropFlags(args).filter((word, i) => !(name === "dotenvx" && i === 0 && word === "run")));
      case "timeout":
        return next(dropFlags(args).slice(1));
      case "dotenv":
      case "env-cmd": {
        const split = args.indexOf("--");
        return split >= 0 ? next(args.slice(split + 1)) : unclear("could not tell where the wrapped command starts");
      }
      case "bash":
      case "sh":
      case "zsh":
      case "pwsh":
      case "powershell": {
        const flag = args.findIndex((word) => /^-\w*c$/.test(word));
        const inner = args[flag + 1];
        if (flag >= 0 && inner !== undefined) return this.items(parseShell(inner), state, stack, out);
        break;
      }
      case "node": {
        // `node --some-flag node_modules/jest/bin/jest.js` starts Jest itself.
        const at = args.findIndex((word) => !word.startsWith("-"));
        const tool = /node_modules\/(?:\.bin\/|.*\/)([\w-]+)(?:\.[cm]?js)?$/.exec((args[at] ?? "").replaceAll("\\", "/"));
        if (tool) return next([tool[1]!, ...args.slice(at + 1)]);
        break;
      }
      case "npm-run-all":
      case "npm-run-all2":
      case "run-s":
      case "run-p":
        return this.runAll(args, state, stack, out, unclear);
      case "concurrently":
        for (const inner of args.filter((word) => !word.startsWith("-") && /\s|:/.test(word))) {
          const short = /^(npm|pnpm|yarn|bun):(\S+)$/.exec(inner);
          this.items(parseShell(short ? `${short[1]} run ${short[2]}` : inner), state, stack, out);
        }
        return;
      case "npx":
      case "bunx":
      case "pnpx":
        return this.execute(args, next, unclear);
      case "npm":
      case "pnpm":
      case "yarn":
      case "yarnpkg":
        return this.packageManager(name === "yarnpkg" ? "yarn" : name, args, state, stack, out, next, unclear);
      case "bun":
        if (args[0] === "run" && args[1] && this.packages.nearest(state.cwd)?.scripts[args[1]]) {
          return this.packageManager("yarn", args, state, stack, out, next, unclear);
        }
        if (args[0] === "x") return next(args.slice(1));
        if (PM_COMMANDS.has(args[0] ?? "install") || args[0] === "build") return void out.unrelated.add(full);
        if (args[0] === "test") return unclear("bun test is not supported");
        // `bun file.ts`, `bun run file.ts` and `bun tsc` start a file or an installed program.
        {
          const rest = dropFlags(args[0] === "run" ? args.slice(1) : args);
          return rest[0] && /[\\/]|\.[cm]?[jt]sx?$/.test(rest[0]) ? next(["node", ...rest]) : next(rest);
        }
      case "deno":
        if (DENO_SAFE.has(args[0] ?? "") || (args[0] === "run" && !/test/i.test(full))) return void out.unrelated.add(full);
        return unclear("deno is not supported");
      case "vp":
        if (VITE_PLUS_SAFE.has(args[0] ?? "")) return void out.unrelated.add(full);
        return unclear("vp is not supported");
    }

    for (const runner of this.runners) {
      const call = runner.parse([name, ...args], state.cwd);
      if (!call) continue;
      if (call.runsNothing) return void out.unrelated.add(full);
      if (state.cwdUnknown) return unclear("the folder is only known when CI runs");
      if (call.problem) return unclear(call.problem);
      const open = call.args.find(isUnresolved);
      if (open) return unclear(`${showWord(open)} is only known when CI runs`);
      const env = Object.fromEntries(Object.entries(state.env).filter(([, value]) => !isUnresolved(value)));
      out.calls.push({ call: { ...call, env }, command: full });
      return;
    }

    const problem = this.suspicion(name, first, args, state.cwd);
    if (problem) unclear(problem);
    else out.unrelated.add(full);
  }

  /** Why an unknown command might run tests, or undefined if it looks unrelated. */
  private suspicion(name: string, first: string, args: string[], cwd: string): string | undefined {
    if (HARMLESS.has(name)) return undefined;
    if (TASK_RUNNERS.has(name)) {
      const tasks = args.filter((word, i) => !word.startsWith("-") && !/^(--filter|-F|--projects?|-p|-C|--cwd)$/.test(args[i - 1] ?? "") && !/^(run|run-many|affected|exec)$/.test(word));
      const targets = args.flatMap((word) => /^--targets?=(.+)$/.exec(word)?.[1]?.split(",") ?? []);
      const all = targets.length ? targets : tasks;
      if (all.length && all.every((task) => SAFE_TASK.test(task.split(/[#:]/).at(-1)!) && !/test/i.test(task))) return undefined;
      return `${name} starts commands this tool cannot follow`;
    }
    if (OTHER_RUNNERS.has(name)) {
      if (args[0] && /^(install|build|login|version|--version|setup|push|pull|run-server|verify|info|cache)/.test(args[0])) return undefined;
      return `${name} is not supported`;
    }

    const interpreter = /^(node|tsx|ts-node|bash|sh|zsh|pwsh|powershell|python3?|zx|esno|jiti)$/.test(name);
    if (interpreter && args.some((word) => /^--test($|=|-)/.test(word))) return "the Node.js test runner is not supported";
    const script = interpreter ? args.find((word) => !word.startsWith("-")) : /[\\/]/.test(first) ? first : undefined;
    if (script !== undefined) {
      if (isUnresolved(script)) return `${showWord(script)} is only known when CI runs`;
      const text = readScript(path.resolve(cwd, script))?.replace(/\/\*[\s\S]*?\*\/|^\s*(\/\/|#).*$/gm, "");
      if (text === undefined) return MENTIONS_TESTS.test([script, ...args].join(" ")) ? `script ${script} could not be read` : undefined;
      if (/test/i.test(path.basename(script)) || MENTIONS_TESTS.test(text) || STARTS_COMMANDS.test(text)) {
        return `script ${script} may run tests`;
      }
      return undefined;
    }
    if (interpreter) return MENTIONS_TESTS.test(args.join(" ")) ? "inline code may run tests" : undefined;
    return /test|spec/i.test([name, ...args].join(" ")) ? `${name} is not a known command` : undefined;
  }

  private execute(args: string[], next: (rest: string[]) => void, unclear: (problem: string) => void): void {
    const rest = [...args];
    while (rest[0]?.startsWith("-")) {
      const flag = rest.shift()!;
      if (flag === "--") break;
      if (/^(-p|--package)$/.test(flag)) rest.shift();
      if (/^(-c|--call)$/.test(flag)) return unclear("npx --call is not supported");
    }
    next(rest);
  }

  private packageManager(
    pm: "npm" | "pnpm" | "yarn",
    all: string[],
    state: State,
    stack: string[],
    out: Resolved,
    next: (rest: string[], change?: Partial<State>) => void,
    unclear: (problem: string) => void,
  ): void {
    const full = [pm, ...all].map(showWord).join(" ");
    const args = [...all];
    const filters: string[] = [];
    let recursive = false;
    let includeRoot = false;
    let ifPresent = false;
    let cwd = state.cwd;

    /** Take package manager flags from the front of the line. */
    const flags = (): void => {
      while (args[0]?.startsWith("-") && args[0] !== "--") {
        const flag = args.shift()!;
        const [key, inline] = flag.split(/=(.*)/s) as [string, string | undefined];
        const value = (): string => inline ?? args.shift() ?? "";
        if (pm === "pnpm" && /^(--filter|-F|--filter-prod)$/.test(key)) filters.push(value());
        else if (pm === "npm" && /^(--workspace|-w)$/.test(key)) filters.push(value());
        else if ((pm === "npm" && /^(--workspaces|-ws)$/.test(key)) || (pm === "pnpm" && /^(-r|--recursive)$/.test(key))) recursive = true;
        else if (/^(--prefix|-C|--dir|--cwd)$/.test(key)) cwd = path.resolve(cwd, value());
        else if (pm === "pnpm" && /^(-w|--workspace-root)$/.test(key)) cwd = this.packages.workspaceRoot(cwd)?.dir ?? cwd;
        else if (key === "--include-workspace-root") includeRoot = true;
        else if (key === "--if-present") ifPresent = true;
        else if (/^(--loglevel|--workspace-concurrency|--reporter|--network-concurrency)$/.test(key)) value();
      }
    };

    flags();
    let verb = args.shift();
    if (pm === "pnpm" && /^(recursive|multi|m)$/.test(verb ?? "")) {
      recursive = true;
      flags();
      verb = args.shift();
    }
    if (pm === "yarn" && verb === "workspace") {
      filters.push(args.shift() ?? "");
      verb = args.shift();
    } else if (pm === "yarn" && verb === "workspaces") {
      const mode = args.shift();
      if (mode === "focus" || mode === "info" || mode === "list") return void out.unrelated.add(full);
      while (args[0]?.startsWith("-")) {
        const flag = args.shift()!;
        if (/^(--include|--exclude|--from|--since)/.test(flag)) return unclear(`yarn workspaces ${flag} is not supported`);
        if (/^(-j|--jobs)$/.test(flag)) args.shift();
      }
      recursive = true;
      verb = args.shift();
    }
    if (verb === undefined) return void out.unrelated.add(full);

    const isExec = verb === "exec" || (pm === "npm" && verb === "x") || verb === "dlx";
    const isRun = verb === "run" || verb === "run-script" || (pm === "npm" && verb === "rum");
    const isTest = verb === "test" || verb === "t" || (pm === "npm" && /^(tst|it|cit|install-test|install-ci-test)$/.test(verb));
    if (isRun || isExec) flags();
    // npm also accepts its own flags after the script name.
    const name = isRun ? args.shift() : isTest ? "test" : verb;
    if (name === undefined) return void out.unrelated.add(full);
    let extra = args;
    if (pm === "npm" && !isExec) {
      const split = args.indexOf("--");
      const own = split < 0 ? args.splice(0) : args.splice(0, split);
      const positional: string[] = [];
      extra = split < 0 ? [] : args.slice(1);
      args.length = 0;
      args.push(...own);
      while (args.length) {
        flags();
        if (args.length) positional.push(args.shift()!);
      }
      extra = [...positional, ...extra];
    } else if (pm === "yarn" && extra[0] === "--") extra = extra.slice(1);

    if ([name, cwd, ...filters].some(isUnresolved)) {
      const safe = PM_COMMANDS.has(name) || (SAFE_TASK.test(name) && !isUnresolved(name));
      return safe ? void out.unrelated.add(full) : unclear("part of the command is only known when CI runs");
    }

    let targets: (Package | undefined)[] = [this.packages.nearest(cwd)];
    if (filters.length || recursive) {
      const picked = this.select(cwd, filters, includeRoot);
      if (typeof picked === "string") return unclear(picked);
      targets = picked;
      ifPresent ||= recursive || pm === "pnpm";
    }

    if (isExec) {
      const rest = extra[0] === "--" ? extra.slice(1) : extra;
      if (!filters.length && !recursive) return this.execute(rest, (r) => next(r, { cwd }), unclear);
      for (const pkg of targets) if (pkg) next(rest, { cwd: pkg.dir });
      return;
    }

    // `pnpm run "/^build:.*/"` runs every script that matches.
    const pattern = pm === "pnpm" ? toRegExp(name) : undefined;
    let found = false;
    for (const pkg of targets) {
      if (!pkg) continue;
      const names = pattern ? Object.keys(pkg.scripts).filter((script) => pattern.test(script)) : [name];
      for (const script of names) {
        if (pkg.scripts[script] === undefined) continue;
        found = true;
        this.script(pkg, script, extra, { ...state, cwd: pkg.dir }, stack, out);
      }
    }
    if (found) return;
    // npm has no shortcut for scripts, so any other word is one of its own commands.
    if (!isRun && (PM_COMMANDS.has(name) || (pm === "npm" && !isTest))) return void out.unrelated.add(full);
    if (!isRun && !isTest && pm !== "npm") {
      // `pnpm vitest` and `yarn vitest` run an installed program.
      for (const pkg of filters.length || recursive ? targets : [undefined]) next([name, ...extra], { cwd: pkg?.dir ?? cwd });
      return;
    }
    if (ifPresent) return void out.unrelated.add(full);
    unclear(`there is no script called ${name}`);
  }

  /** Packages chosen by `--filter`, `--workspace` or a recursive run. Returns a message if unsupported. */
  private select(cwd: string, filters: string[], includeRoot: boolean): Package[] | string {
    const root = this.packages.workspaceRoot(cwd);
    if (!root) return "no workspaces were found for this command";
    const members = this.packages.members(root);
    const everything = includeRoot ? [root, ...members] : members;
    if (!filters.length) return everything;

    const matches = (filter: string): Package[] | undefined => {
      if (/\.\.\.|\[/.test(filter)) return undefined;
      const folder = /^\{(.+)\}$/.exec(filter)?.[1] ?? filter;
      const match = picomatch(folder.replace(/^\.\//, "").replace(/\/$/, ""));
      const byPath = [root, ...members].filter((pkg) => match(relativeTo(cwd, pkg.dir)) || match(relativeTo(root.dir, pkg.dir)));
      const byName = [root, ...members].filter((pkg) => pkg.name === filter || picomatch.isMatch(pkg.name, filter));
      const bareName = members.filter((pkg) => pkg.name.split("/")[1] === filter);
      return byName.length ? byName : byPath.length ? byPath : bareName;
    };
    const wanted = new Set<Package>();
    const positive = filters.filter((filter) => !filter.startsWith("!"));
    if (!positive.length) everything.forEach((pkg) => wanted.add(pkg));
    for (const filter of positive) {
      const found = matches(filter);
      if (!found) return `filter ${filter} is not supported`;
      if (!found.length) return `filter ${filter} matches no package`;
      found.forEach((pkg) => wanted.add(pkg));
    }
    for (const filter of filters.filter((f) => f.startsWith("!"))) {
      const found = matches(filter.slice(1));
      if (!found) return `filter ${filter} is not supported`;
      found.forEach((pkg) => wanted.delete(pkg));
    }
    return [...wanted];
  }

  private script(pkg: Package, name: string, extra: string[], state: State, stack: string[], out: Resolved): void {
    const id = scriptId(pkg, name);
    if (stack.includes(id)) return; // The script calls itself.
    for (const part of [`pre${name}`, name, `post${name}`]) {
      const text = pkg.scripts[part];
      if (text === undefined) continue;
      out.scripts.add(scriptId(pkg, part));
      const items = parseShell(text);
      const last = items.findLast((item) => item.type === "command");
      if (part === name && last?.type === "command") last.words.push(...extra.map(textWord));
      this.items(items, { ...state, cwd: pkg.dir }, [...stack, id], out);
    }
  }

  private runAll(args: string[], state: State, stack: string[], out: Resolved, unclear: (problem: string) => void): void {
    const pkg = this.packages.nearest(state.cwd);
    if (!pkg) return unclear("no package.json was found");
    for (const pattern of args.filter((word) => !word.startsWith("-"))) {
      const [name, ...extra] = pattern.split(/\s+/) as [string, ...string[]];
      // Here ":" separates parts, the way "/" does in a path.
      const match = picomatch(name.replaceAll(":", "/"));
      const found = Object.keys(pkg.scripts).filter((script) => match(script.replaceAll(":", "/")));
      if (!found.length) unclear(`there is no script called ${name}`);
      for (const script of found) this.script(pkg, script, extra, state, stack, out);
    }
  }
}

const relativeTo = (from: string, to: string): string => path.relative(from, to).replaceAll("\\", "/") || ".";

function assignments(line: string[]): { env: Env; rest: string[] } {
  const env: Env = {};
  let i = 0;
  for (; i < line.length; i++) {
    const match = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(line[i]!);
    if (!match) break;
    env[match[1]!] = match[2]!;
  }
  return { env, rest: line.slice(i) };
}

const dropFlags = (args: string[]): string[] => {
  const start = args.findIndex((word) => !word.startsWith("-"));
  return start < 0 ? [] : args.slice(start);
};

/** `./node_modules/.bin/jest.cmd` and `vitest@3` become `jest` and `vitest`. */
function programName(word: string): string {
  const base = word.replaceAll("\\", "/").split("/").at(-1)!;
  if (word.startsWith("@") && !word.startsWith("@/")) return base.split("@")[0]!;
  return base.replace(/\.(cmd|exe|ps1)$/i, "").replace(/(?<=.)@.*$/, "");
}

function toRegExp(name: string): RegExp | undefined {
  const source = /^\/(.+)\/$/.exec(name)?.[1];
  try {
    return source === undefined ? undefined : new RegExp(source);
  } catch {
    return undefined;
  }
}

function readScript(file: string): string | undefined {
  for (const name of [file, `${file}.js`, `${file}.ts`, `${file}.mjs`, path.join(file, "index.js")]) {
    if (existsSync(name) && statSync(name).isFile()) return readFileSync(name, "utf8");
  }
  return undefined;
}
