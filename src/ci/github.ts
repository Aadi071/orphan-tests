import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document } from "yaml";
import { toPosix } from "../paths.js";
import { SetupError, type CiCommand, type CiContext, type CiPlugin, type Trigger } from "../types.js";

type Dict = Record<string, unknown>;
/** Known values, addressed as `matrix.node` or `inputs.name`. */
type Values = Record<string, unknown>;

interface Loaded {
  file: string;
  data: Dict;
  line(keys: (string | number)[]): number | undefined;
}

interface Scope {
  trigger: Trigger;
  values: Values;
  env: Record<string, string>;
  cwd: string;
  condition?: string;
  shell?: string;
  label: string;
}

const MAX_COMBINATIONS = 256;

export const githubActions: CiPlugin = {
  name: "github-actions",
  async collect(context) {
    const reader = new Reader(context);
    for (const file of context.trackedFiles) {
      if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)) reader.workflow(file);
    }
    return reader.commands;
  },
};

class Reader {
  commands: CiCommand[] = [];
  private cache = new Map<string, Loaded>();

  constructor(private context: CiContext) {}

  workflow(file: string): void {
    const loaded = this.load(file);
    const trigger = triggerOf(loaded.data.on);
    // A workflow that is only `workflow_call` is reached through its callers.
    if (trigger) this.jobs(loaded, trigger, {}, [file]);
  }

  private jobs(loaded: Loaded, trigger: Trigger, values: Values, stack: string[], condition?: string): void {
    const { data } = loaded;
    const workflowEnv = stringEnv(data.env, values);
    const workflowCwd = defaultRun(data, "working-directory");
    const workflowShell = defaultRun(data, "shell");
    for (const [id, value] of Object.entries(dict(data.jobs))) {
      const job = dict(value);
      const off = isFalse(job.if);
      const jobCondition = conditionOf(job.if) ?? condition;
      for (const matrix of combinations(dict(job.strategy).matrix)) {
        const known: Values = { ...values, matrix };
        const scope: Scope = {
          trigger: off ? "never" : trigger,
          values: known,
          env: { ...workflowEnv, ...stringEnv(job.env, known) },
          cwd: defaultRun(job, "working-directory") ?? workflowCwd ?? ".",
          label: `job ${id}`,
          ...(jobCondition && { condition: jobCondition }),
        };
        const system = fill(Array.isArray(job["runs-on"]) ? job["runs-on"].join(" ") : String(job["runs-on"] ?? ""), known);
        const shell = defaultRun(job, "shell") ?? workflowShell ?? (/windows/i.test(system) ? "pwsh" : undefined);
        if (shell) scope.shell = fill(shell, known);
        if (typeof job.uses === "string") {
          this.reusable(loaded, id, job.uses, dict(job.with), scope, stack);
        } else {
          this.steps(loaded, job.steps, ["jobs", id, "steps"], scope, stack);
        }
      }
    }
  }

  private reusable(from: Loaded, id: string, uses: string, inputs: Dict, scope: Scope, stack: string[]): void {
    const local = localPath(uses);
    if (!local || !this.context.trackedFiles.includes(local)) {
      this.push(from, ["jobs", id, "uses"], scope, uses, ".", `workflow ${uses} is not in this repo`);
      return;
    }
    if (stack.includes(local)) return;
    const called = this.load(local);
    const declared = dict(dict(dict(called.data.on).workflow_call).inputs);
    this.jobs(called, scope.trigger, inputValues(declared, inputs, scope.values), [...stack, local], scope.condition);
  }

  private steps(loaded: Loaded, steps: unknown, at: (string | number)[], scope: Scope, stack: string[]): void {
    if (!Array.isArray(steps)) return;
    steps.forEach((value, index) => {
      const step = dict(value);
      const condition = conditionOf(step.if) ?? scope.condition;
      const own: Scope = {
        ...scope,
        trigger: isFalse(step.if) ? "never" : scope.trigger,
        env: { ...scope.env, ...stringEnv(step.env, scope.values) },
        ...(condition && { condition }),
      };
      const where = [...at, index];
      if (typeof step.run === "string") {
        const cwd = typeof step["working-directory"] === "string" ? step["working-directory"] : scope.cwd;
        const shell = typeof step.shell === "string" ? fill(step.shell, scope.values) : scope.shell;
        this.push(loaded, [...where, "run"], { ...own, ...(shell && { shell }) }, step.run, cwd);
      } else if (typeof step.uses === "string") {
        this.action(loaded, [...where, "uses"], step.uses, dict(step.with), own, stack);
      }
    });
  }

  private action(from: Loaded, at: (string | number)[], uses: string, inputs: Dict, scope: Scope, stack: string[]): void {
    const local = localPath(uses);
    if (local !== undefined) {
      const file = ["action.yml", "action.yaml"]
        .map((name) => path.posix.join(local, name))
        .find((name) => this.context.trackedFiles.includes(name));
      if (!file) {
        this.push(from, at, scope, uses, ".", `action ${uses} was not found in this repo`);
        return;
      }
      if (stack.includes(file)) return;
      const action = this.load(file);
      const runs = dict(action.data.runs);
      if (runs.using === "composite") {
        const folder = path.posix.join(toPosix(this.context.root), local);
        const values = { ...inputValues(dict(action.data.inputs), inputs, scope.values), github: { action_path: folder } };
        const env = { ...scope.env, GITHUB_ACTION_PATH: folder };
        this.steps(action, runs.steps, ["runs", "steps"], { ...scope, values, env, cwd: "." }, [...stack, file]);
      } else if (/test/i.test(uses)) {
        this.push(from, at, scope, uses, ".", `action ${uses} is a program, not a list of commands`);
      }
      return;
    }

    // Actions such as nick-fields/retry take the command as an input.
    const given = ["command", "run", "script", "test-script", "cmd"].find((key) => typeof inputs[key] === "string");
    const name = uses.split("@")[0]!;
    if (given && !name.startsWith("actions/github-script")) {
      const folder = inputs["working-directory"] ?? inputs.working_directory;
      this.push(from, at, scope, String(inputs[given]), typeof folder === "string" ? folder : ".");
    } else if (/jest|vitest|cypress|playwright/i.test(name) && !/setup|install|cache|report-action$|upload|publish/i.test(name.replace("jest-coverage-report-action", "jest"))) {
      this.push(from, at, scope, uses, ".", `action ${name} may run tests`);
    }
  }

  private push(loaded: Loaded, at: (string | number)[], scope: Scope, run: string, cwd: string, problem?: string): void {
    const line = loaded.line(at);
    const folder = fill(cwd, scope.values);
    const command: CiCommand = {
      run: fill(run, scope.values),
      cwd: path.resolve(this.context.root, folder),
      trigger: scope.trigger,
      env: scope.env,
      source: { file: loaded.file, ...(line && { line }), label: scope.label },
      ...(scope.condition && { condition: scope.condition }),
      ...(scope.shell && !problem && { shell: scope.shell }),
    };
    if (problem) command.problem = problem;
    else if (folder.includes("${{")) {
      command.cwd = this.context.root;
      command.cwdUnknown = true;
    }
    this.commands.push(command);
  }

  private load(file: string): Loaded {
    const known = this.cache.get(file);
    if (known) return known;
    const lines = new LineCounter();
    const full = path.join(this.context.root, file);
    const doc = parseDocument(existsSync(full) ? readFileSync(full, "utf8") : "", { lineCounter: lines, merge: true });
    if (doc.errors.length) throw new SetupError(`${file} is not valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`);
    const loaded: Loaded = { file, data: dict(doc.toJS()), line: (keys) => lineOf(doc, lines, keys) };
    this.cache.set(file, loaded);
    return loaded;
  }
}

function lineOf(doc: Document, lines: LineCounter, keys: (string | number)[]): number | undefined {
  let node: unknown = doc.contents;
  let offset: number | undefined;
  for (const key of keys) {
    if (isMap(node)) {
      const pair = node.items.find((item) => isScalar(item.key) && item.key.value === key);
      if (isScalar(pair?.key) && pair.key.range) offset = pair.key.range[0];
      node = pair?.value;
    } else if (isSeq(node)) node = node.items[key as number];
    else break;
  }
  return offset === undefined ? undefined : lines.linePos(offset).line;
}

/** Undefined when the workflow can only be called by other workflows. */
export function triggerOf(on: unknown): Trigger | undefined {
  const events = typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys(dict(on));
  const own = events.filter((event) => event !== "workflow_call");
  if (!own.length) return undefined;
  return own.every((event) => event === "workflow_dispatch") ? "manual" : "automatic";
}

const dict = (value: unknown): Dict =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Dict) : {};

const bare = (value: unknown): string => String(value).trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").trim();
const isFalse = (value: unknown): boolean => value !== undefined && bare(value) === "false";

function conditionOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = bare(value);
  return ["", "true", "false", "always()", "success()", "!cancelled()"].includes(text) ? undefined : text;
}

function defaultRun(data: Dict, key: "working-directory" | "shell"): string | undefined {
  const value = dict(dict(data.defaults).run)[key];
  return typeof value === "string" ? value : undefined;
}

function localPath(uses: string): string | undefined {
  return uses.startsWith("./") ? path.posix.normalize(uses).replace(/\/$/, "") : undefined;
}

function stringEnv(env: unknown, values: Values): Record<string, string> {
  return Object.fromEntries(
    Object.entries(dict(env)).map(([key, value]) => [key, fill(value === null ? "" : String(value), values)]),
  );
}

function inputValues(declared: Dict, given: Dict, outer: Values): Values {
  const inputs: Dict = {};
  for (const [name, spec] of Object.entries(declared)) {
    const value = given[name] ?? dict(spec).default;
    if (value !== undefined) inputs[name] = typeof value === "string" ? fill(value, outer) : value;
  }
  return { inputs };
}

/** Replace `${{ matrix.x }}` and similar when the value is written in the file. */
export function fill(text: string, values: Values): string {
  return text.replace(/\$\{\{\s*([\w.-]+)\s*\}\}/g, (whole, name: string) => {
    if (name === "github.workspace") return ".";
    let value: unknown = values;
    for (const key of name.split(".")) {
      value = typeof value === "object" && value !== null ? (value as Dict)[key] : undefined;
    }
    return ["string", "number", "boolean"].includes(typeof value) ? String(value) : whole;
  });
}

/** Every matrix combination, following GitHub's rules for `include` and `exclude`. */
export function combinations(matrix: unknown): Dict[] {
  const { include, exclude, ...axes } = dict(matrix);
  let base: Dict[] = [{}];
  for (const [name, options] of Object.entries(axes)) {
    // A computed axis stays unknown, so `${{ matrix.name }}` is left in place.
    if (!Array.isArray(options)) continue;
    base = base.flatMap((combo) => options.map((option) => ({ ...combo, [name]: option as unknown })));
    if (base.length > MAX_COMBINATIONS) return [{}];
  }
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  if (Array.isArray(exclude)) {
    base = base.filter((combo) => !exclude.some((rule) => Object.entries(dict(rule)).every(([k, v]) => same(combo[k], v))));
  }
  if (!Array.isArray(include)) return base;

  const hasAxes = Object.values(axes).some(Array.isArray);
  const result = hasAxes ? base.map((combo) => ({ ...combo })) : [];
  const originals = hasAxes ? base : [];
  for (const entry of include.map(dict)) {
    let used = false;
    originals.forEach((original, i) => {
      if (Object.entries(entry).every(([key, value]) => !(key in original) || same(original[key], value))) {
        Object.assign(result[i]!, entry);
        used = true;
      }
    });
    if (!used) result.push(entry);
  }
  return result.length ? result : [{}];
}
