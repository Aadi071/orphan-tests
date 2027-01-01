import path from "node:path";
import picomatch from "picomatch";
import type { TrackedFiles } from "./files.js";
import type { Package, Packages } from "./packages.js";
import { toPosix } from "./paths.js";
import { parsePowerShell } from "./powershell.js";
import { nodeRunIndex } from "./runners/node.js";
import { mentionsRunner, Scripts, TEST_FILE } from "./scripts.js";
import { evaluate, isShellGlob, isUnresolved, markExpressions, parseShell, showWord, textWord, withoutGlobMarks, type ShellItem, type Word } from "./shell.js";
import { Turbo, ambiguousWorkspaceLinks, workspaceLinks } from "./turbo.js";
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
  arrays?: Record<string, string[] | undefined>;
  /** Functions defined earlier in the same script. */
  functions?: Set<string>;
  /** `shopt -s globstar` was used, so `**` covers any depth. */
  globstar?: boolean;
}

export interface Context {
  env?: Env;
  cwdUnknown?: boolean;
  /** As written in the workflow, or PowerShell for a Windows job. */
  shell?: string;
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
  terraform test touch tr tree true tsc tsup typeset ulimit umask uname uniq unset unzip uv uvx vercel wait wc wget
  where which whoami wrangler xz yamllint yes yq zip changeset semantic-release size-limit knip publint attw madge dpdm
  license-checker cspell markdownlint stylelint commitlint lint-staged husky typedoc ctest flow depcruise swift xcodebuild xcrun codesign setup launchctl defaults osascript vite rollup esbuild webpack swc rimraf
  orphan-tests mkdirp copyfiles cpx shx del-cli wait-on actionlint zizmor rg popd typos lychee pkg-pr-new nuxi sort-package-json ncu`);

/** Test tools without a runner plugin. */
const OTHER_RUNNERS = words(`cypress mocha ava tap jasmine karma wtr web-test-runner wdio testcafe nightwatch qunit
  uvu tape borp poku react-scripts craco detox storybook-test test-storybook stryker cucumber-js ng lage lerna turbo nx
  wireit moon rush just task make bazel bazelisk earthly act mise`);
const CONTAINERS = words("docker docker-compose podman buildah nerdctl");

const TASK_RUNNERS = words("turbo nx lerna lage make just task rush moon wireit ng");
const SAFE_TASK = /^(build|lint|format|fmt|type-?check|types|clean|dev|start|docs?|compile|codegen|generate|install|deploy|publish|release|prepare|login|link|prune|version|changed|ls|list|show|reset|daemon|telemetry)([:_-](?!.*test).*)?$/i;

const PM_COMMANDS = words(`install i ci clean-install ic install-clean add remove rm uninstall un update up upgrade audit publish pack config cache version link
  unlink login logout whoami view info show ls list outdated prune rebuild dedupe store fetch import setup set env root bin help
  init create why deploy patch approve-builds pkg access dist-tag owner search token fund doctor plugin plugins global policies
  autoclean npm constraints unplug import-package`);

const DENO_SAFE = words("fmt lint check publish cache info install doc compile bundle upgrade types coverage add remove outdated --version");
const VITE_PLUS_SAFE = words("fmt lint check build dev pack preview install add remove update env --version");

const BUN_SWITCH = words("--bun --silent --smol --no-env-file --watch --hot --no-install --prefer-offline --if-present --no-exit-on-error");

const INTERPRETER = /^(node|tsx|ts-node|bash|sh|zsh|pwsh|powershell|python[\d.]*|py|zx|esno|jiti|electron)$/;
const SHELL = /^(ba|z)?sh$/;
const RUNS_JS = /^(node|tsx|ts-node|esno|jiti|electron)$/;
/** PowerShell's own commands, such as `Test-Path`. */
const CMDLET = /^[A-Z][A-Za-z]*-[A-Z]\w+$/;
const CMDLET_STARTS_PROGRAMS = /^(Start-Process|Start-Job|Invoke-Expression|Invoke-Command)$/;
/** Options of `xargs` whose value is the next word. */
const XARGS_VALUE = /^(-[0oprtx]*[adEILnPsJRS]|--(arg-file|delimiter|max-args|max-procs|max-chars|process-slot-var))$/;
const CONCURRENTLY_VALUE = words("-n --names -c --prefix-colors -p --prefix -l --prefix-length -t --timestamp-format -m --max-processes -s --success --hide --show --default-input-target -ks --kill-signal --kill-timeout --restart-tries --restart-delay");
const CONCURRENTLY_SWITCH = words("-k --kill-others --kill-others-on-fail -r --raw -g --group -i --handle-input --no-color --timings --pad-prefix");
const START_SERVER_VALUE = words("--expect --expected --proxy-host --proxy-protocol --proxy-port --proxy-user --proxy-password --proxy-pass");
const VOLTA_VALUE = words("--node --npm --pnpm --yarn --env");
const VOLTA_SWITCH = words("--bundled-npm --no-pnpm --no-yarn --verbose --very-verbose --quiet");
const FNM_VALUE = words("--using --node-dist-mirror --fnm-dir --log-level --arch --version-file-strategy");
const FNM_SWITCH = words("--corepack-enabled --resolve-engines=true --resolve-engines=false");
/** Programs that often come after a wrapper, as in `retry 3 npx jest`. */
const WRAPPED = /^(npx|npm|pnpm|pnpx|yarn|bun|bunx|node)$/;
const WRAPPED_RUNNER = /^(vitest|jest|mocha|playwright)$/;
const TEST_ARGUMENT = /^(run-?)?(unit-?|e2e-?|integration-?)?tests?([:_-].*)?$/i;

export class Resolver {
  constructor(
    private root: string,
    private packages: Packages,
    private runners: RunnerPlugin[],
    private tracked: TrackedFiles,
  ) {
    this.localScripts = new Scripts(root);
    this.turbo = new Turbo(packages);
  }

  private localScripts: Scripts;
  private turbo: Turbo;

  /** Follow shell text down to the runner commands it starts. */
  resolve(run: string, cwd: string, { env = {}, cwdUnknown = false, shell = "bash" }: Context = {}): Resolved {
    const out: Resolved = { calls: [], unclear: [], unrelated: new Set(), scripts: new Set() };
    const known: Env = { GITHUB_WORKSPACE: toPosix(this.root), ...env };
    const marked = Object.fromEntries(Object.entries(known).map(([key, value]) => [key, markExpressions(value)]));
    const program = shell.split(" ")[0]!;
    if (/^(python|node|perl|ruby)/.test(program)) {
      // The step is a program in another language.
      if (mentionsRunner(run)) out.unclear.push({ command: `${program} script`, cwd, problem: `inline ${program} code may run tests` });
      return out;
    }
    const text = program === "cmd" ? run.replace(/^\s*@?(rem\b|::).*$/gim, "") : run;
    const items = /^(pwsh|powershell)$/.test(program) ? parsePowerShell(run) : parseShell(text);
    const globstar = program === "zsh" || /\bglobstar\b/.test(shell) || /\bshopt\s+-s\s+(\w+\s+)*globstar\b/.test(run);
    this.items(items, { cwd, env: marked, cwdUnknown, globstar }, [], out);
    return out;
  }

  resolveScript(pkg: Package, name: string): Resolved {
    const out: Resolved = { calls: [], unclear: [], unrelated: new Set(), scripts: new Set() };
    this.script(pkg, name, [], { cwd: pkg.dir, env: {} }, [], out);
    return out;
  }

  private items(items: ShellItem[], start: State, stack: string[], out: Resolved): void {
    let state: State = { ...start, env: { ...start.env }, arrays: {}, functions: new Set(start.functions) };
    const assigned = new Set<string>();
    /** A variable set twice may depend on a condition, so its value is not known. */
    const assign = (target: State, values: Env): void => {
      for (const [name, value] of Object.entries(values)) {
        const before = target.env[name];
        const changed = assigned.has(name) && before !== value;
        if (changed && before !== undefined && before.length > 500) continue; // Already unknown.
        target.env[name] = changed ? markExpressions(`\${{ ${showWord(before ?? "")} or ${showWord(value)} }}`) : value;
        assigned.add(name);
      }
    };
    const saved: State[] = [];
    const pushed: State[] = [];
    for (const item of items) {
      if (item.type === "open") saved.push({ ...state, env: { ...state.env } });
      else if (item.type === "close") state = saved.pop() ?? state;
      else if (item.type === "function") state.functions!.add(item.name);
      else if (item.type === "array") {
        const again = item.append || item.name in state.arrays!;
        state.arrays![item.name] = again ? undefined : item.words.flatMap((word) => evaluate(word, state.env, state.arrays));
      } else {
        const line = withoutCommand(item.words.flatMap((word) => evaluate(word, state.env, state.arrays)));
        const name = line[0];
        if (name === "cd" || name === "pushd" || name === "Set-Location" || name === "Push-Location") {
          if (name === "pushd" || name === "Push-Location") pushed.push(state);
          const target = line.slice(1).find((word) => !word.startsWith("-")) ?? ".";
          state = isUnresolved(target)
            ? { ...state, cwdUnknown: true }
            : { ...state, cwd: path.resolve(state.cwd, target) };
        } else if (name === "popd" || name === "Pop-Location") {
          state = { ...(pushed.pop() ?? state), env: state.env };
        } else if (name === "export") {
          assign(state, assignments(line.slice(1)).env);
        } else {
          const { env, rest } = assignments(line);
          if (rest.length) this.command(rest, { ...state, env: { ...state.env, ...env } }, stack, out);
          else assign(state, env);
        }
      }
    }
  }

  private command(line: string[], state: State, stack: string[], out: Resolved): void {
    const full = showWord(line.join(" ")).replaceAll(`${toPosix(this.root)}/`, "");
    const unclear = (problem: string): void => {
      out.unclear.push({ command: full, cwd: state.cwdUnknown ? this.root : state.cwd, problem });
    };
    const next = (rest: string[], change: Partial<State> = {}): void => {
      const { env, rest: command } = assignments(rest);
      if (command.length) this.command(command, { ...state, ...change, env: { ...state.env, ...env } }, stack, out);
    };
    // `$RUNNER_TEMP/gitleaks` is still recognisable by its last part.
    const known = isUnresolved(line[0]!) ? /[\\/]([\w.-]+)$/.exec(line[0]!)?.[1] : line[0]!;
    if (known === undefined) {
      // `$SUDO bash x.sh`: the unknown part only wraps a command that is known.
      if (line[1] && (INTERPRETER.test(line[1]) || /^(npm|npx|pnpm|yarn|bun)$/.test(line[1]))) return next(line.slice(1));
      const text = showWord(line[0]!);
      const computed = /\$\(| or /.test(text) && !mentionsRunner(line.join(" "));
      if (computed || /python/i.test(text) || /\.py$/.test(line[1] ?? "")) return void out.unrelated.add(full);
      return unclear("the program name is only known when CI runs");
    }
    const first = withoutGlobMarks(known);
    let args = line.slice(1).flatMap((word) => this.expandGlob(word, state));
    if (state.functions?.has(first)) return;
    const name = programName(first);

    /** The script to follow, unless something about it is uncertain. */
    let shellFile: string | undefined = line[0];
    // Wrappers: the real command comes later on the line.
    switch (name) {
      case "cross-env":
      case "cross-env-shell":
        return next(dropFlags(args));
      case "env": {
        const rest = [...args];
        while (rest[0]?.startsWith("-")) if (/^(-u|--unset|-C|--chdir|-S)$/.test(rest.shift()!)) rest.shift();
        return rest.length ? next(rest) : void out.unrelated.add(full);
      }
      case "sudo":
      case "nice": {
        const rest = [...args];
        while (rest[0]?.startsWith("-")) if ((name === "nice" ? /^(-n|--adjustment)$/ : /^(-[ug]|--user|--group)$/).test(rest.shift()!)) rest.shift();
        return rest.length ? next(rest) : void out.unrelated.add(full);
      }
      case "c8":
      case "nyc": {
        // Options such as `--reporter lcov` have a value, which is not the command.
        const valueOption = name === "c8"
          ? /^(-[rtoxnec]|--(reporter|temp-directory|reports?-dir|exclude|include|extension|src|config|lines|functions|branches|statements|watermarks|resolve|wrapper-length))$/
          : /^(-[rtxnei]|--(reporter|temp-dir|report-dir|exclude|include|extension|require|cache-dir|cwd|lines|functions|branches|statements|watermarks|nycrc-path|ignore-class-methods|parser-plugins))$/;
        const rest = [...args];
        while (rest[0]?.startsWith("-")) {
          const flag = rest.shift()!;
          if (flag === "--") break;
          // A switch can be followed by `true` or `false`.
          if (valueOption.test(flag) || (!flag.includes("=") && /^(true|false)$/.test(rest[0] ?? ""))) rest.shift();
        }
        return rest.length ? next(rest) : void out.unrelated.add(full);
      }
      case "exec":
      case "nohup":
      case "xvfb-run":
      case "time":
      case "stdbuf":
      case "setsid":
      case "caffeinate":
      case "call":
        return next(dropFlags(args));
      case "dotenvx": {
        const [command, ...rest] = dropFlags(args);
        if (!args.includes("run") && !isUnresolved(command ?? "")) return void out.unrelated.add(full);
        if (command !== "run") return unclear("expected dotenvx run");
        if (rest[0] && !rest[0].startsWith("-")) return next(rest);
        const split = rest.indexOf("--");
        if (split < 0 || !rest[split + 1]) return unclear("expected a command after dotenvx run --");
        return next(rest.slice(split + 1));
      }
      case "timeout": {
        const rest = [...args];
        while (rest[0]?.startsWith("-")) if (/^(-k|-s|--kill-after|--signal)$/.test(rest.shift()!)) rest.shift();
        return next(rest.slice(1));
      }
      case "doppler":
      case "op":
      case "infisical":
      case "with-env": {
        const split = args.indexOf("--");
        return split >= 0 ? next(args.slice(split + 1)) : void out.unrelated.add(full);
      }
      case "percy": {
        const split = args.indexOf("--");
        const before = (split < 0 ? args : args.slice(0, split)).slice(1).map(textWord);
        // In `percy exec yarn test -- --ci` the `--` belongs to the wrapped command.
        const starts = args[0] === "exec" && before.some((_, i) => this.mayStartTests([{ type: "command", words: before.slice(i) }], state, stack));
        if (starts) return unclear("could not tell where the wrapped command starts");
        return split >= 0 ? next(args.slice(split + 1)) : void out.unrelated.add(full);
      }
      case "mise": {
        const split = args.indexOf("--");
        const options = split < 0 ? args : args.slice(0, split);
        let command: string | undefined;
        let shellText: string | undefined;
        let folder: string | undefined;
        for (let i = 0; i < options.length; i++) {
          const word = options[i]!;
          const [key, inline] = word.split(/=(.*)/s) as [string, string | undefined];
          if (/^(-C|--cd)$/.test(key)) folder = inline ?? options[++i];
          else if (command && /^(-c|--command)$/.test(key)) shellText = inline ?? options[++i];
          else if (/^(-E|--env|-j|--jobs)$/.test(key)) i += inline === undefined ? 1 : 0;
          else if (/^-\w*[Cc]/.test(word)) return unclear(`mise option ${showWord(word)} is not supported`);
          else if (!word.startsWith("-")) command ??= word;
        }
        if (command !== "exec" && command !== "x") break;
        const change: Partial<State> = folder === undefined ? {} : isUnresolved(folder) ? { cwdUnknown: true } : { cwd: path.resolve(state.cwd, folder) };
        if (shellText !== undefined) return this.items(parseShell(shellText), { ...state, ...change }, stack, out);
        return split >= 0 ? next(args.slice(split + 1), change) : unclear("mise exec needs -- before the command");
      }
      case "volta":
      case "fnm": {
        const rest = [...args];
        const values = name === "volta" ? VOLTA_VALUE : FNM_VALUE;
        const switches = name === "volta" ? VOLTA_SWITCH : FNM_SWITCH;
        const env: string[] = [];
        /** Take the options from the front, and return the first one that is unknown or has no value. */
        const badOption = (): string | undefined => {
          while (rest[0]?.startsWith("-")) {
            const word = rest.shift()!;
            if (word === "--") return;
            const [key, inline] = word.split(/=(.*)/s) as [string, string | undefined];
            if (switches.has(word)) continue;
            const value = values.has(key) ? inline ?? rest.shift() : undefined;
            if (!value || value.startsWith("-")) return word;
            if (name === "volta" && key === "--env") env.push(value);
          }
        };
        const verb = name === "volta" ? "run" : "exec";
        const early = badOption();
        if (early) return this.wrapsTests(rest, state, stack) ? unclear(`${name} option ${showWord(early)} is not supported`) : void out.unrelated.add(full);
        if (rest.shift() !== verb) return void out.unrelated.add(full);
        const late = badOption();
        if (late) return unclear(`${name} ${verb} option ${showWord(late)} is not supported or has no value`);
        return rest.length ? next([...env, ...rest]) : unclear(`${name} ${verb} has no command to run`);
      }
      case "dotenv": {
        const split = args.indexOf("--");
        return split >= 0 ? next(args.slice(split + 1)) : unclear("could not tell where the wrapped command starts");
      }
      case "env-cmd": {
        const valueOptions = new Set(["-f", "--file"]);
        const environmentOptions = new Set(["-e", "--environments"]);
        const booleanOptions = new Set([
          "-v", "--version", "-x", "--expand-envs", "--recursive", "--fallback",
          "--no-override", "--silent", "--use-shell", "--verbose", "-h", "--help",
        ]);
        const split = args.indexOf("--");
        const prefix = split < 0 ? args : args.slice(0, split);
        const rest = split < 0 ? undefined : args.slice(split + 1);
        for (let i = 0; i < prefix.length;) {
          const word = prefix[i];
          if (word === undefined) break;
          if (valueOptions.has(word)) {
            const value = prefix[i + 1];
            if (!value || value.startsWith("-")) return unclear(`env-cmd ${word} needs a value`);
            i += 2;
            continue;
          }
          if (word.startsWith("--file=")) {
            i++;
            continue;
          }
          if (environmentOptions.has(word)) {
            if (split < 0) return unclear("env-cmd environment lists can consume multiple values; use -- before the command");
            const value = prefix[i + 1];
            if (!value || value.startsWith("-")) return unclear(`env-cmd ${word} needs a value`);
            i++;
            const start = i;
            while (i < prefix.length) {
              const environment = prefix[i];
              if (!environment || environment.startsWith("-")) break;
              i++;
            }
            // env-cmd 10 takes one value here and runs the rest; 11 takes every word up to --.
            const swallowed = prefix.slice(start + 1, i);
            const mayBeCommand = swallowed.some((_, j) => this.mayStartTests([{ type: "command", words: swallowed.slice(j).map(withFileNames) }], state, stack));
            if (mayBeCommand || !rest?.[0] || rest[0].startsWith("-")) return unclear("could not tell where the wrapped command starts");
            continue;
          }
          if (word.startsWith("--environments=")) {
            i++;
            continue;
          }
          if (booleanOptions.has(word)) {
            i++;
            continue;
          }
          if (word.startsWith("-")) return unclear(`env-cmd option ${word} is not supported`);
          // A later -- belongs to the wrapped command (e.g. npm test -- --ci).
          return next(args.slice(i));
        }
        if (rest) return next(rest);
        return void out.unrelated.add(full);
      }
      case "xargs": {
        const rest = [...args];
        while (rest[0]?.startsWith("-")) if (XARGS_VALUE.test(rest.shift()!)) rest.shift();
        const starts = rest.length > 0 && this.mayStartTests([{ type: "command", words: [...rest.map(withFileNames), [{ unknown: "files" }]] }], state, stack);
        return starts ? unclear("what xargs passes on is only known when CI runs") : void out.unrelated.add(full);
      }
      case "find": {
        const starts = args.some((word, i) => {
          if (!/^-(exec|ok)(dir)?$/.test(word)) return false;
          const rest = args.slice(i + 1);
          const end = rest.findIndex((part) => part === ";" || part === "+");
          return this.mayStartTests([{ type: "command", words: (end < 0 ? rest : rest.slice(0, end)).map(withFileNames) }], state, stack);
        });
        return starts ? unclear("the files that find passes on are only known when CI runs") : void out.unrelated.add(full);
      }
      case ".":
      case "source":
        return args[0] && this.sourceMayRunTests(args[0], state) ? unclear(`script ${showWord(args[0])} may run tests`) : void out.unrelated.add(full);
      case "eval":
        return this.items(parseShell(args.join(" ")), state, stack, out);
      case "git": {
        const at = args.indexOf("bisect");
        if (at < 0 || args[at + 1] !== "run") break;
        const starts = this.mayStartTests([{ type: "command", words: args.slice(at + 2).map(textWord) }], state, stack);
        return starts ? unclear("git bisect runs the command on older commits") : void out.unrelated.add(full);
      }
      case "ssh":
        return mentionsRunner(args.join(" ")) ? unclear("ssh may run tests on another computer") : void out.unrelated.add(full);
      case "trap": {
        const starts = this.mayStartTests(parseShell(args.find((word) => !word.startsWith("-")) ?? ""), state, stack);
        return starts ? unclear("trap may run tests at a later moment") : void out.unrelated.add(full);
      }
      case "bash":
      case "sh":
      case "zsh": {
        // Only options before the file belong to the interpreter. Later flags are script arguments.
        let i = 0;
        let plain = true;
        // In zsh, `**` always covers any depth.
        let globstar = state.globstar || name === "zsh";
        while (/^[-+]/.test(args[i] ?? "")) {
          const flag = args[i++]!;
          if (flag === "--") break;
          const value = args[i];
          if (/^-\w*c\w*$/.test(flag) && value !== undefined) return this.items(parseShell(value), { ...state, globstar }, stack, out);
          // `bash -n` only checks the syntax.
          if (/^-[a-z]*n[a-z]*$/.test(flag)) return void out.unrelated.add(full);
          if (flag === "-O" && value === "globstar") globstar = true;
          if (/^[-+]\w*o$/i.test(flag)) i++;
          // Other options may change how the script runs.
          plain &&= /^-[eux]+$/.test(flag) || (/^-[eux]*o$/.test(flag) && value === "pipefail");
        }
        args = args.slice(i);
        shellFile = plain ? args[0] : undefined;
        break;
      }
      case "pwsh":
      case "powershell": {
        const flag = args.findIndex((word) => /^-\w*c$/.test(word));
        const inner = args[flag + 1];
        if (flag >= 0 && inner !== undefined) return this.items(parseShell(inner), state, stack, out);
        break;
      }
      case "node": {
        // `node --run <script>` runs a package.json script, without pre/post scripts.
        const runAt = nodeRunIndex(args);
        if (typeof runAt === "string") return unclear(`unknown Node option before --run: ${runAt}`);
        if (runAt >= 0) {
          const flag = args[runAt]!;
          const scriptName = flag === "--run" ? args[runAt + 1] : flag.slice("--run=".length);
          if (!scriptName || scriptName.startsWith("-") || isUnresolved(scriptName)) {
            return unclear("the script name for node --run is only known when CI runs");
          }
          if (state.cwdUnknown) return unclear("the folder is only known when CI runs");
          const pkg = this.packages.nearest(state.cwd);
          if (!pkg) return unclear("no package.json was found");
          if (pkg.scripts[scriptName] === undefined) return unclear(`there is no script called ${scriptName}`);
          const rest = args.slice(runAt + (flag === "--run" ? 2 : 1));
          const extra = rest[0] === "--" ? rest.slice(1) : [];
          return this.script(pkg, scriptName, extra, state, stack, out, { prePost: false });
        }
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
      case "conc":
      case "concurrently": {
        const commands: string[] = [];
        let options = true;
        for (let i = 0; i < args.length; i++) {
          const word = args[i]!;
          if (options && word === "--") {
            options = false;
          } else if (options && word.startsWith("-")) {
            const [flag] = word.split("=", 1);
            const combinedSwitches = /^-[a-z]{2,}$/.test(word) &&
              [...word.slice(1)].every((letter) => CONCURRENTLY_SWITCH.has(`-${letter}`));
            if (CONCURRENTLY_VALUE.has(flag!)) {
              if (word.includes("=")) continue;
              if (args[i + 1] === undefined || args[i + 1]!.startsWith("-")) {
                return unclear(`concurrently option ${flag} has no value`);
              }
              i++;
            } else if (!CONCURRENTLY_SWITCH.has(word) && !combinedSwitches) {
              return unclear(`concurrently option ${word} is not supported`);
            }
          } else {
            commands.push(word);
          }
        }
        for (const inner of commands) {
          const text = inner
            .replace(/^(["'])((?:(?!\1).)+)\1$/s, "$2")
            .replace(/^(npm|pnpm|yarn|bun):(?=\S)/, "$1 run ")
            .replace(/^node:(?=\S)/, "node --run ")
            .replace(/^deno:(?=\S)/, "deno task ");
          // The same search as in concurrently, which also finds `npm run test:*` when it is written out.
          const [whole, command = "", pattern = "", extra = ""] = /((?:npm|yarn|pnpm|bun) run|node --run|deno task) (\S+)([^&]*)/.exec(text) ?? [];
          if (!pattern.includes("*")) {
            this.items(parseShell(text), state, stack, out);
            continue;
          }
          const pkg = this.packages.at(state.cwd);
          if (state.cwdUnknown || !pkg) {
            unclear("concurrently wildcard needs a package.json in the command folder");
            continue;
          }
          const parts = /^([\w.:/-]*)\*([\w.:/-]*)(?:\(!([\w:/-]+)\))?$/.exec(pattern);
          // concurrently leaves out what comes before the script or after `&`.
          if (!parts || whole !== text || command === "deno task") {
            unclear(`concurrently wildcard ${showWord(text)} is not supported`);
            continue;
          }
          const [, prefix = "", suffix = "", exclusion] = parts;
          const found = Object.keys(pkg.scripts).filter((script) =>
            script.startsWith(prefix) && script.endsWith(suffix) &&
            script.length >= prefix.length + suffix.length && !(exclusion && script.includes(exclusion))
          );
          if (!found.length) unclear(`no scripts match concurrently wildcard ${pattern}`);
          for (const script of found) {
            if (/^[\w.:/-]+$/.test(script) && !script.startsWith("-")) {
              this.items(parseShell(`${command} ${script}${extra}`), state, stack, out);
            } else {
              unclear(`concurrently wildcard matched unsupported script name ${script}`);
            }
          }
        }
        return;
      }
      case "start-server-and-test":
      case "server-test":
      case "start-test": {
        if (state.cwdUnknown) return unclear("the folder is only known when CI runs");
        const commands = serverAndTest(args);
        if (typeof commands === "string") return unclear(`${name} ${commands}`);
        // Only the package.json in this folder counts. Any other word is a shell command.
        const pkg = this.packages.nearest(state.cwd);
        const scripts = pkg && path.resolve(pkg.dir) === path.resolve(state.cwd) ? pkg.scripts : {};
        for (const inner of commands) this.items(parseShell(scripts[inner] ? `npm run ${inner}` : inner), state, stack, out);
        return;
      }
      case "npx":
      case "bunx":
      case "pnpx":
        return this.execute(args, next, unclear);
      case "npm":
      case "pnpm":
      case "yarn":
      case "yarnpkg":
        return this.packageManager(name === "yarnpkg" ? "yarn" : name, args, state, stack, out, next, unclear);
      case "bun": {
        // Options can come before `test` and `run`, and between `run` and the script name.
        let cwd = state.cwd;
        const rest = [...args];
        const filters: string[] = [];
        const takeOptions = (afterRun = false): string | undefined => {
          while (rest[0]?.startsWith("-")) {
            const word = rest[0];
            const [key, value] = word.split(/=(.*)/s) as [string, string | undefined];
            // Before `run`, Bun only accepts a folder that is written with `=`.
            const folder = key === "--cwd" ? value ?? (afterRun ? rest[1] : undefined) : undefined;
            if (folder && !isUnresolved(folder)) {
              cwd = path.resolve(cwd, folder);
              if (value === undefined) rest.shift();
            } else if (/^(--filter|-F)$/.test(key) && (value ? afterRun : rest[1])) {
              // `bun --filter=web test` runs Bun's own tests in this folder, so that form stays unknown.
              filters.push(value ?? rest[1]!);
              if (value === undefined) rest.shift();
            } else if (key === "--elide-lines" && value === undefined) {
              rest.shift();
            } else if (!BUN_SWITCH.has(word) && !(value && /^(--env-file|--preload|-r|--elide-lines)$/.test(key))) return word;
            rest.shift();
          }
        };
        let odd = takeOptions();
        const isRun = !odd && !filters.length && rest[0] === "run";
        if (isRun) {
          rest.shift();
          odd = takeOptions(true);
        }
        const mayTest = (): boolean => rest.some((word) => /^tests?\b.*\*/i.test(word) || TEST_ARGUMENT.test(word) || this.anyScriptMayStartTests(word));
        if (odd && mayTest()) return unclear(`bun option ${showWord(odd)} is not supported`);
        if (!odd && filters.length) {
          const [script, ...extra] = rest;
          const picked = state.cwdUnknown ? "the folder is only known when CI runs" : this.bunFilter(cwd, filters);
          // Newer versions of Bun run `pretest` and `posttest` of a package even if it has no `test`.
          const loose = typeof picked === "string" ? [] : picked.filter((pkg) => script && pkg.scripts[script] === undefined);
          if (loose.some((pkg) => [`pre${script}`, `post${script}`].some((part) => pkg.scripts[part] !== undefined && this.anyScriptMayStartTests(part)))) {
            return unclear(`a package has pre${script} or post${script}, but no ${script}`);
          }
          const targets = typeof picked === "string" ? [] : picked.filter((pkg) => script && pkg.scripts[script] !== undefined);
          if (!script || !targets.length) {
            return mayTest() ? unclear(typeof picked === "string" ? picked : `there is no script called ${showWord(script!)}`) : void out.unrelated.add(full);
          }
          if (extra[0] === "--") extra.shift();
          for (const pkg of targets) this.script(pkg, script, extra, { ...state, cwd: pkg.dir }, stack, out, { extraForAll: true });
          return;
        }
        if (!odd) args = isRun ? ["run", ...rest] : rest;
        if (args[0] === "test") {
          const end = args.includes("--") ? args.indexOf("--") : args.length;
          const at = args.findIndex((word, i) => i < end && /^--cwd(=|$)/.test(word));
          const folder = args[at]?.includes("=") ? args[at].slice("--cwd=".length) : args[at + 1];
          if (at > 0 && folder && !isUnresolved(folder)) {
            args.splice(at, args[at]!.includes("=") ? 1 : 2);
            cwd = path.resolve(cwd, folder);
          }
          if (cwd === state.cwd) break;
          return next(["bun", ...args], { cwd });
        }
        if (args[0] === "run" && args[1] && this.packages.nearest(cwd)?.scripts[args[1]]) {
          return this.packageManager("yarn", args, { ...state, cwd }, stack, out, next, unclear);
        }
        if (args[0] === "x") return next(args.slice(1), { cwd });
        if (PM_COMMANDS.has(args[0] ?? "install") || args[0] === "build") return void out.unrelated.add(full);
        // `bun file.ts`, `bun run file.ts` and `bun tsc` start a file or an installed program.
        const command = dropFlags(args[0] === "run" ? args.slice(1) : args);
        return command[0] && /[\\/]|\.[cm]?[jt]sx?$/.test(command[0]) ? next(["node", ...command], { cwd }) : next(command, { cwd });
      }
      case "deno":
        if (DENO_SAFE.has(args[0] ?? "") || (args[0] === "run" && !/test/i.test(full))) return void out.unrelated.add(full);
        return unclear("deno is not supported");
      case "vp":
        if (args[0] === "test") break;
        if (VITE_PLUS_SAFE.has(args[0] ?? "")) return void out.unrelated.add(full);
        return unclear("vp is not supported");
      case "turbo": {
        const steps = state.cwdUnknown ? "the folder is only known when CI runs" : this.turbo.plan(args, state.cwd);
        if (typeof steps === "string") return this.suspicion(name, args) ? unclear(steps) : void out.unrelated.add(full);
        if (!steps.length) out.unrelated.add(full);
        for (const { pkg, script, args: extra } of steps) this.script(pkg, script, extra, state, stack, out);
        return;
      }
    }

    for (const runner of this.runners) {
      const call = runner.parse([name, ...args], state.cwd);
      if (!call) continue;
      if (call.runsNothing) return void out.unrelated.add(full);
      if (state.cwdUnknown) return unclear("the folder is only known when CI runs");
      if (call.problem) return unclear(call.problem);
      const open = call.args.find(isUnresolved);
      if (open) return unclear(`${showWord(open)} is only known when CI runs`);
      const env = Object.fromEntries(
        Object.entries(state.env).filter(([key, value]) => !isUnresolved(value) && !/^GITHUB_(WORKSPACE|ACTION_PATH)$/.test(key)),
      );
      out.calls.push({ call: { ...call, env }, command: full });
      return;
    }

    if (INTERPRETER.test(name) || /[\\/]/.test(first)) {
      if (shellFile?.endsWith(".sh") && !state.cwdUnknown && !isUnresolved(shellFile)) {
        const file = path.resolve(state.cwd, shellFile);
        const id = `shell:${file}`;
        const items = !stack.includes(id) && this.tracked.has(file) ? this.localScripts.simpleShell(file, SHELL.test(name) ? name : undefined) : undefined;
        // A child shell starts in the caller's directory. Its cd and assignments stay local.
        if (items) return this.items(items, { cwd: state.cwd, env: state.env }, [...stack, id], out);
      }
      // A script that cannot be followed is only unclear when it could run tests at all.
      const script = this.localScript(name, first, args, state);
      if (script?.runs) {
        out.calls.push({ call: { runner: "node", cwd: state.cwd, args: [script.runs], env: {} }, command: full });
        return;
      }
      if (script) {
        // `node wrapper.mjs -- pnpm test` starts the command after `--`.
        const split = args.indexOf("--");
        const inner = split < 0 ? [] : args.slice(split + 1);
        if (inner[0] && !inner[0].startsWith("-")) return next(inner);
        const problem = script.problem ?? (this.wrapsTests(args, state, stack) ? "the script may run the test command in its arguments" : undefined);
        return problem ? unclear(problem) : void out.unrelated.add(full);
      }
    }
    const isKnown = CMDLET.test(name) || name.startsWith("%") || [HARMLESS, CONTAINERS, TASK_RUNNERS, OTHER_RUNNERS].some((names) => names.has(name));
    const problem = this.suspicion(name, args) ?? (!isKnown && this.wrapsTests(args, state, stack) ? `${name} is not a known command` : undefined);
    if (problem) unclear(problem);
    else out.unrelated.add(full);
  }

  /** True for arguments that hold a test command, as in `retry 3 npx jest` and `su node -c 'npx jest'`. */
  private wrapsTests(args: string[], state: State, stack: string[]): boolean {
    // `--lang jest` only names a runner.
    const at = args.findIndex((word, i) => WRAPPED.test(word) || (WRAPPED_RUNNER.test(word) && !/^--?\w/.test(args[i - 1] ?? "")));
    if (at >= 0 && this.mayStartTests([{ type: "command", words: args.slice(at).map(textWord) }], state, stack)) return true;
    const flag = args.findIndex((word) => /^(-\w*c|--command)$/.test(word));
    const text = flag < 0 ? undefined : args[flag + 1];
    return text !== undefined && /\s/.test(text) && this.mayStartTests(parseShell(text), state, stack);
  }

  private seenScripts: Set<string> | undefined;

  /** Whether a script with this name starts tests in any package. Looks at each name once, because scripts can call each other. */
  private anyScriptMayStartTests(name: string): boolean {
    const isFirst = !this.seenScripts;
    const seen = (this.seenScripts ??= new Set());
    try {
      if (seen.has(name)) return false;
      seen.add(name);
      return this.packages.all.some((pkg) => {
        if (pkg.scripts[name] === undefined) return false;
        const inner = this.resolveScript(pkg, name);
        return inner.calls.length > 0 || inner.unclear.length > 0;
      });
    } finally {
      if (isFirst) this.seenScripts = undefined;
    }
  }

  /** For commands that start another one in a way that cannot be followed exactly. */
  private mayStartTests(items: ShellItem[], state: State, stack: string[]): boolean {
    const inner: Resolved = { calls: [], unclear: [], unrelated: new Set(), scripts: new Set() };
    this.items(items, state, stack, inner);
    return inner.calls.length > 0 || inner.unclear.length > 0;
  }

  /** The shell replaces an unquoted pattern with matching files, or keeps it if there are none. */
  private expandGlob(word: string, state: State): string[] {
    const plain = withoutGlobMarks(word);
    if (!isShellGlob(word) || isUnresolved(word) || state.cwdUnknown) return [plain];
    // Without globstar, `**` means the same as `*`.
    const found = this.tracked.match(state.globstar ? plain : plain.replace(/\*\*+/g, "*"), state.cwd);
    return found.length ? found.map((file) => relativeTo(state.cwd, path.join(this.root, file))) : [plain];
  }

  /** The files in the repo that a script name can mean when its folder is only known when CI runs. */
  private possibleFiles(word: string, state: State): string[] {
    if (!isUnresolved(word) && !state.cwdUnknown) return [path.resolve(state.cwd, word)];
    const end = isUnresolved(word) ? /[\\/]([\w.-]+)$/.exec(word)?.[1] : toPosix(word).replace(/^(\.\.?\/)+/, "");
    if (!end) return [];
    return this.tracked.named(path.posix.basename(end)).filter((file) => `/${file}`.endsWith(`/${end}`)).map((file) => path.join(this.root, file));
  }

  /** A file read with `source` usually only sets variables, so an unknown one counts only if it is named after tests. */
  private sourceMayRunTests(word: string, state: State): boolean {
    const answers = this.possibleFiles(word, state).map((file) => this.localScripts.mayRunTests(file, state.cwd)).filter((answer) => answer !== undefined);
    return answers.length ? answers.includes(true) : /test[^\\/]*\.(ba|z)?sh$/i.test(word);
  }

  /** Looks at `node script.mjs` and `./script.sh`. Undefined if no script file is named. */
  private localScript(name: string, first: string, args: string[], state: State): { runs?: string; problem?: string } | undefined {
    const interpreted = INTERPRETER.test(name);
    const isPython = /^py/.test(name);
    if (isPython && args.some((word) => /^-\w*m$/.test(word))) return {};
    if (args[0] === "--check") return {};
    const word = interpreted ? args.find((arg) => !arg.startsWith("-")) : first;
    // For a shell, `args` starts at the file.
    const inline = interpreted && !SHELL.test(name) && args.some((arg) => /^(-\w*[cep]|--eval|--print|-Command)$/.test(arg));
    if (inline || word === undefined) return mentionsRunner(args.join(" ")) && !isPython && /spawn|exec/.test(args.join(" ")) ? { problem: "inline code may run tests" } : {};

    let file = path.resolve(state.cwd, word);
    if (isUnresolved(word)) {
      // `$SOME_FOLDER/script.sh` can often be recognised by its name.
      const base = /[\\/]([\w.-]+)$/.exec(word)?.[1];
      const same = base === undefined ? [] : this.tracked.named(base);
      if (same.length !== 1) return isPython ? {} : { problem: `${showWord(word)} is only known when CI runs` };
      file = path.join(this.root, same[0]!);
    }
    if (RUNS_JS.test(name) && TEST_FILE.test(file) && this.tracked.has(file)) {
      return state.cwdUnknown ? { problem: "the folder is only known when CI runs" } : { runs: toPosix(file) };
    }
    if (state.cwdUnknown && !isUnresolved(word) && this.possibleFiles(word, state).some((other) => this.localScripts.mayRunTests(other, state.cwd))) {
      return { problem: "the folder is only known when CI runs" };
    }
    const answer = this.localScripts.mayRunTests(file, state.cwd);
    if (answer === undefined) {
      const mentions = !isPython && (mentionsRunner([word, ...args].join(" ")) || /test/i.test(path.basename(word)));
      return mentions ? { problem: `script ${showWord(word)} could not be read` } : {};
    }
    return answer ? { problem: `script ${showWord(word)} may run tests` } : {};
  }

  /** Why an unknown command might run tests, or undefined if it looks unrelated. */
  private suspicion(name: string, args: string[]): string | undefined {
    if (HARMLESS.has(name) || name.startsWith("%")) return undefined;
    const text = args.join(" ");
    if (CMDLET.test(name)) return CMDLET_STARTS_PROGRAMS.test(name) && mentionsRunner(text) ? `${name} may run tests` : undefined;
    if (CONTAINERS.has(name) && !args.some((word) => /^(run|exec|up|build|start)$/.test(word))) return undefined;
    if (CONTAINERS.has(name)) return mentionsRunner(text) || args.some((word) => TEST_ARGUMENT.test(word)) ? `${name} may run tests in a container` : undefined;
    if (TASK_RUNNERS.has(name)) {
      const tasks = args.filter((word, i) => !word.startsWith("-") && !/^(--filter|-F|--projects?|-p|-C|--cwd)$/.test(args[i - 1] ?? "") && !/^(run|run-many|affected|exec)$/.test(word));
      const targets = args.flatMap((word) => /^--targets?=(.+)$/.exec(word)?.[1]?.split(",") ?? []);
      // Lerna has its own commands, whose arguments are not tasks.
      const all = targets.length ? targets : name === "lerna" && !/^(run|exec)$/.test(args[0] ?? "") ? tasks.slice(0, 1) : tasks;
      if (all.length && all.every((task) => SAFE_TASK.test(task.split(/[#:]/).at(-1)!) && !/test/i.test(task))) return undefined;
      return `${name} starts commands this tool cannot follow`;
    }
    if (OTHER_RUNNERS.has(name)) {
      if (args[0] && /^(install|build|login|version|--version|setup|push|pull|run-server|verify|info|cache)/.test(args[0])) return undefined;
      return `${name} is not supported`;
    }
    return /test|spec/i.test(name) || args.some((word) => TEST_ARGUMENT.test(word)) ? `${name} is not a known command` : undefined;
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
    let publicOnly = false;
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
      // `foreach` starts at the root package. Without these flags it only covers the folder it runs in.
      includeRoot = mode === "foreach";
      let everything = mode !== "foreach" || this.packages.nearest(cwd) === this.packages.workspaceRoot(cwd);
      let dependencies = false;
      while (args[0]?.startsWith("-")) {
        const flag = args.shift()!;
        const [key, inline] = flag.split(/=(.*)/s) as [string, string | undefined];
        if (/^(-[a-zA-Z]*A[a-zA-Z]*|--all)$/.test(flag)) everything = true;
        if (/^(-[a-zA-Z]*R[a-zA-Z]*|--recursive)$/.test(flag)) dependencies = true;
        if (flag === "--no-private") publicOnly = true;
        if (/^(--from|--since)$/.test(key)) return unclear(`yarn workspaces ${key} is not supported`);
        if (/^(--include|--exclude)$/.test(key)) {
          const pattern = inline ?? args.shift() ?? "";
          // Yarn compares these with the exact folder, so they do not mean the same as a pnpm filter.
          if (/^!|\/$/.test(pattern)) return unclear(`yarn workspaces ${key} ${showWord(pattern)} is not supported`);
          // Yarn 3 and older only compare names.
          const isFolder = pattern === "." || (pattern.includes("/") && !pattern.startsWith("@"));
          if (isFolder && !/^yarn@([4-9]|\d\d)/.test(this.packages.workspaceRoot(cwd)?.packageManager ?? "")) {
            return unclear(`yarn workspaces ${key} ${showWord(pattern)} depends on the version of Yarn`);
          }
          filters.push(key === "--exclude" ? `!${pattern}` : pattern);
        } else if (/^(-j|--jobs)$/.test(key)) {
          if (inline === undefined) args.shift();
        }
      }
      if (dependencies || !everything) {
        const starts = this.mayStartTests([{ type: "command", words: ["yarn", "workspaces", "foreach", "-A", ...args].map(textWord) }], { ...state, cwd }, stack);
        return starts ? unclear("yarn workspaces foreach without -A only covers some of the packages") : void out.unrelated.add(full);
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
      const picked = this.select(cwd, filters, includeRoot, pm === "pnpm", pm !== "yarn");
      if (typeof picked === "string") return unclear(picked);
      targets = publicOnly ? picked.filter((pkg) => !pkg.private) : picked;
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
    if (ifPresent || (SAFE_TASK.test(name) && !/test/i.test(name))) return void out.unrelated.add(full);
    unclear(`there is no script called ${name}`);
  }

  /** Packages chosen by `--filter`, `--workspace` or a recursive run. Returns a message if unsupported. */
  private select(
    cwd: string,
    filters: string[],
    includeRoot: boolean,
    strictWorkspaceLinks = false,
    allowBareNameFallback = true,
  ): Package[] | string {
    const root = this.packages.workspaceRoot(cwd);
    if (!root) return "no workspaces were found for this command";
    const members = this.packages.members(root);
    const everything = includeRoot ? [root, ...members] : members;
    if (!filters.length) return everything;

    const matches = (filter: string): Package[] | string | undefined => {
      const [, before, target, after] = /^(\.\.\.\^?)?(.*?)(\^?\.\.\.)?$/.exec(filter) ?? [];
      if (!target || /[\[\]]|^\w+:/.test(target)) return undefined;
      const folder = /^\{(.+)\}$/.exec(target)?.[1] ?? target;
      const match = picomatch(folder.replace(/^\.\//, "").replace(/\/$/, ""));
      const byPath = [root, ...members].filter((pkg) => match(relativeTo(cwd, pkg.dir)) || match(relativeTo(root.dir, pkg.dir)));
      const byName = [root, ...members].filter((pkg) => pkg.name === target || picomatch.isMatch(pkg.name, target));
      const bareName = allowBareNameFallback
        ? members.filter((pkg) => pkg.name.split("/")[1] === target)
        : [];
      const selected = byName.length ? byName : byPath.length ? byPath : bareName;
      if (!selected.length || (!before && !after)) return selected;

      let uncertainDependency: string | undefined;
      const next = before
        ? (pkg: Package): Package[] =>
            members.filter((candidate) => {
              if (strictWorkspaceLinks && ambiguousWorkspaceLinks(candidate, members).includes(pkg)) {
                uncertainDependency ??= `filter ${filter} crosses a dependency with a plain version range that pnpm may resolve from the registry`;
              }
              return workspaceLinks(candidate, members, strictWorkspaceLinks).includes(pkg);
            })
        : (pkg: Package): Package[] => {
            if (strictWorkspaceLinks && ambiguousWorkspaceLinks(pkg, members).length) {
              uncertainDependency ??= `filter ${filter} crosses a dependency with a plain version range that pnpm may resolve from the registry`;
            }
            return workspaceLinks(pkg, members, strictWorkspaceLinks);
          };
      const reached = new Set<Package>(selected);
      const pending = [...selected];
      for (let i = 0; i < pending.length; i++) {
        for (const linked of next(pending[i]!)) {
          if (reached.has(linked)) continue;
          reached.add(linked);
          pending.push(linked);
        }
      }
      if (uncertainDependency) return uncertainDependency;
      if (before?.endsWith("^") || after?.startsWith("^")) selected.forEach((pkg) => reached.delete(pkg));
      return [...reached];
    };
    const wanted = new Set<Package>();
    const positive = filters.filter((filter) => !filter.startsWith("!"));
    if (!positive.length) everything.forEach((pkg) => wanted.add(pkg));
    for (const filter of positive) {
      const found = matches(filter);
      if (typeof found === "string") return found;
      if (!found) return `filter ${filter} is not supported`;
      if (!found.length) return `filter ${filter} matches no package`;
      found.forEach((pkg) => wanted.add(pkg));
    }
    for (const filter of filters.filter((f) => f.startsWith("!"))) {
      const found = matches(filter.slice(1));
      if (typeof found === "string") return found;
      if (!found) return `filter ${filter} is not supported`;
      found.forEach((pkg) => wanted.delete(pkg));
    }
    return [...wanted];
  }

  /** Packages that `bun --filter` picks. Returns a message if that is not certain. */
  private bunFilter(cwd: string, filters: string[]): Package[] | string {
    const root = this.packages.workspaceRoot(cwd);
    if (!root) return "no workspaces were found for this command";
    const members = this.packages.members(root);
    // Bun 1.3 and older also run packages that `workspaces` excludes with `!`.
    const withExcluded = this.packages.members({ ...root, workspaces: root.workspaces.filter((pattern) => !pattern.startsWith("!")) });
    const picked = new Set<Package>();
    for (const filter of filters) {
      if (isUnresolved(filter)) return "part of the command is only known when CI runs";
      const depends = `bun filter ${filter} depends on the version of Bun`;
      if (/^!|\.\.\.|[{}()[\]|^\\]/.test(filter) || path.isAbsolute(filter)) return depends;
      const match = filter.startsWith(".")
        ? picomatch(path.posix.join(relativeTo(root.dir, cwd), filter).replace(/\/$/, ""))
        : picomatch(filter === "*" ? "**" : filter);
      const matches = (pkg: Package): boolean => (filter.startsWith(".") ? match(relativeTo(root.dir, pkg.dir)) : pkg.name !== "" && match(pkg.name));
      if (withExcluded.some((pkg) => matches(pkg) && !members.includes(pkg))) return depends;
      members.filter(matches).forEach((pkg) => picked.add(pkg));
    }
    return picked.size ? [...picked] : `filter ${filters.join(", ")} matches no package`;
  }

  private script(
    pkg: Package,
    name: string,
    extra: string[],
    state: State,
    stack: string[],
    out: Resolved,
    /** `extraForAll`: the pre and post scripts get the extra arguments too. */
    { prePost = true, extraForAll = false }: { prePost?: boolean; extraForAll?: boolean } = {},
  ): void {
    const id = scriptId(pkg, name);
    if (stack.includes(id)) {
      if (stack.some((entry) => entry.startsWith("shell:"))) {
        out.unclear.push({ command: name, cwd: pkg.dir, problem: `script ${name} calls itself through a shell script` });
      }
      return;
    }
    for (const part of prePost ? [`pre${name}`, name, `post${name}`] : [name]) {
      const text = pkg.scripts[part];
      if (text === undefined) continue;
      out.scripts.add(scriptId(pkg, part));
      const items = parseShell(text);
      const last = items.findLast((item) => item.type === "command");
      if ((part === name || extraForAll) && last?.type === "command") last.words.push(...extra.map(textWord));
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

/** `command npx jest` and `builtin cd x` do the same as without the first word. `command -v` only looks a program up. */
function withoutCommand(line: string[]): string[] {
  const { rest } = assignments(line);
  if (!/^(command|builtin)$/.test(rest[0] ?? "")) return line;
  const start = /^(-p|--)$/.test(rest[1] ?? "") ? 2 : 1;
  return rest[start] && !rest[start].startsWith("-") ? [...line.slice(0, line.length - rest.length), ...rest.slice(start)] : line;
}

/** `find` and `xargs` put file names in the place of `{}`. */
const withFileNames = (word: string): Word => word.split("{}").flatMap((text, i) => [...(i ? [{ unknown: "{}" }] : []), ...textWord(text)]);

const dropFlags = (args: string[]): string[] => {
  const start = args.findIndex((word) => !word.startsWith("-"));
  return start < 0 ? [] : args.slice(start);
};

/** `./node_modules/.bin/jest.cmd` and `vitest@3` become `jest` and `vitest`. */
function programName(word: string): string {
  if (/^@playwright\/test(@|$)/.test(word)) return "playwright";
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

/**
 * The commands that `start-server-and-test` starts: one or two servers, then the tests.
 * Returns a message when the words do not fit any form it accepts.
 */
function serverAndTest(args: string[]): string[] | string {
  const given: string[] = [];
  let quote: string | undefined;
  for (const word of args) {
    // Quotes that reach the program, as on Windows, keep words together.
    if (quote) given.push(`${given.pop()} ${word}`);
    else given.push(word);
    if (quote) quote = word.endsWith(quote) ? undefined : quote;
    else if (/^['"`]/.test(word) && (word.length === 1 || !word.endsWith(word[0]!))) quote = word[0];
  }

  const found: string[] = [];
  for (let i = 0; i < given.length; i++) {
    const word = given[i]!;
    if (!word.startsWith("-")) {
      // The program also accepts a quote that is never closed.
      found.push(/^['"`]/.test(word) ? word.slice(1, word.length > 1 && word.endsWith(word[0]!) ? -1 : undefined) : word);
      continue;
    }
    const [flag] = word.split("=", 1);
    if (!START_SERVER_VALUE.has(flag!)) return `option ${showWord(word)} is not supported`;
    if (word.includes("=")) continue;
    const value = given[++i];
    if (value === undefined || value.startsWith("-")) return `option ${flag} has no value`;
  }

  const isAddress = (word: string): boolean => word.split("|").every((part) => /^(https?:\/\/|https?-(get|head|options)|:?\d)/.test(part));
  const [first = "", second = "", third = "", , fifth = ""] = found;
  if (found.length === 1 && isAddress(first)) return ["start", "test"];
  if (found.length === 2 && isAddress(first) !== isAddress(second)) return isAddress(first) ? ["start", second] : [first, "test"];
  if (found.length === 3) return [first, third];
  if (found.length === 5) return [first, third, fifth];
  return "needs a server, an address and a test command";
}
