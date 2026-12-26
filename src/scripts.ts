import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isInside, realpath } from "./paths.js";
import { literal, parseShell, type ShellItem } from "./shell.js";

/** `.test.` and `.spec.` files, in any script language. */
export const TEST_FILE = /\.(test|spec)\.[\w.-]+$/;

const MAX_FILES = 80;
const JS = /\.[cm]?[jt]sx?$/;
const PYTHON = /\.py$/;
const EXTENSIONS = ["", ".js", ".ts", ".mjs", ".cjs", ".mts", ".tsx", "/index.js", "/index.ts"];

const JS_STARTS_PROGRAMS =
  /child_process|execa|cross-spawn|tinyexec|nano-spawn|shelljs|worker_threads|\bBun\.(spawn|\$)|["'](zx|bun)["'/]|\bspawn(Sync)?\s*\(|\bexec(Sync|File|FileSync)?\s*\(/;
const PYTHON_STARTS_PROGRAMS = /\bsubprocess\b|\bos\.(system|exec|popen|spawn|posix_spawn)|\bpexpect\b|\basyncio\.create_subprocess/;
const JS_RUNS_TESTS_ITSELF = /["'](node:test|vitest\/node|@jest\/core|jest|jest-cli|mocha|@playwright\/test)["']/;

/** Playwright is also used as a plain library, so only `playwright test` counts. */
const RUNNER = /\b(vitest|jest|cypress|mocha|jasmine|karma|wdio)\b|\bplaywright(\/cli)?["'`,\s[\]]{1,20}test\b|(^|[\s"'`])--test\b|\bnode:test\b/;
/** For example `pnpm run test:unit` or `spawn("pnpm", ["run", "test"])`. */
const PACKAGE_TEST = /\b(npm|pnpm|yarn|bun|npx|bunx|turbo|nx|vp|deno|make)\b[^;]{0,200}?\btest/i;

export const mentionsRunner = (text: string): boolean => RUNNER.test(text) || PACKAGE_TEST.test(text);

/** Commands that are harmless themselves, but can start another one, as in `find . -exec npx jest {} +`. */
const STARTS_ANOTHER = /^(command|builtin|find|ssh)\s/;

/** Decides whether a local script could start JavaScript tests, by reading it and the files it uses. */
export class Scripts {
  private known = new Map<string, boolean>();

  constructor(private root: string) {}

  /**
   * Only follow literal commands. The general CI parser also visits conditional and function bodies.
   * `shell` is the program that runs the file, when the command names it.
   */
  simpleShell(file: string, shell?: string): ShellItem[] | undefined {
    let source: string;
    try {
      if (!isInside(realpath(this.root), realpath(file)) || !isFile(file)) return;
      source = readFileSync(file, "utf8");
    } catch {
      return;
    }
    if (source.startsWith("#!") && !/^#!.*\b(?:bash|sh|zsh)\b/.test(source)) return;
    const text = withoutComments(source, file);
    if (/(?:^|[\n;&|({!])\s*(?:case|if|for|while|until|function|source|\.|eval|exec|exit|return)(?:\s|$)/.test(text)) return;
    // There, `**` covers any depth. Read as `*`, deeper files would look like files that never run.
    const zsh = shell ? shell === "zsh" : /^#!.*\bzsh\b/.test(source);
    if (/\bglobstar\b/.test(text) || (zsh && text.includes("**"))) return;
    const items = parseShell(text);
    for (const item of items) {
      if (item.type !== "command") return;
      const words = item.words.map(literal);
      if (words.includes(undefined)) return;
      const line = words.join(" ");
      if (STARTS_ANOTHER.test(line) && mentionsRunner(line)) return;
    }
    return items;
  }

  /** Undefined when the script does not exist. */
  mayRunTests(file: string, cwd: string): boolean | undefined {
    const start = findFile(file);
    if (!start) return undefined;
    const key = `${start}\0${cwd}`;
    let answer = this.known.get(key);
    if (answer === undefined) {
      answer = this.inspect(start, cwd);
      this.known.set(key, answer);
    }
    return answer;
  }

  private inspect(start: string, cwd: string): boolean {
    const seen = new Set([start]);
    const queue = [start];
    let starts = false;
    let mentions = false;
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
      // Too much to read means that nothing can be said for certain.
      if (seen.size > MAX_FILES) return true;
      const text = withoutComments(readFileSync(file, "utf8"), file);
      const isJs = JS.test(file) || /^#!.*\b(node|tsx|bun)\b/.test(text);
      const isPython = !isJs && (PYTHON.test(file) || /^#!.*python/.test(text));
      if (isJs && JS_RUNS_TESTS_ITSELF.test(text)) return true;
      const startsHere = isJs ? JS_STARTS_PROGRAMS.test(text) : isPython ? PYTHON_STARTS_PROGRAMS.test(text) : true;
      starts ||= startsHere;
      mentions ||= mentionsRunner(text);
      if (starts && mentions) return true;

      const next = isJs ? imports(text, file) : [];
      if (startsHere) next.push(...this.scriptsNamedIn(text, file, cwd));
      for (const used of next) {
        // Importing or starting a test file runs it.
        if (TEST_FILE.test(used)) return true;
        if (!seen.has(used)) {
          seen.add(used);
          queue.push(used);
        }
      }
    }
    return false;
  }

  private scriptsNamedIn(text: string, file: string, cwd: string): string[] {
    const names = new Set([...text.matchAll(/[\w@.-][\w@./-]*\.(?:[cm]?[jt]s|sh|bash|py|ps1)\b/g)].map((match) => match[0]));
    return [...names].flatMap((name) => {
      const found = [cwd, path.dirname(file), this.root].map((dir) => path.resolve(dir, name)).find(isFile);
      return found && isInside(this.root, found) && !found.includes("node_modules") ? [found] : [];
    });
  }
}

function imports(text: string, file: string): string[] {
  return [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.[^"']+)["']/g)].flatMap((match) => {
    const found = findFile(path.resolve(path.dirname(file), match[1]!));
    return found && JS.test(found) ? [found] : [];
  });
}

function withoutComments(text: string, file: string): string {
  if (JS.test(file)) return text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  return text.replace(/^\s*#(?!!).*$/gm, "");
}

const isFile = (file: string): boolean => existsSync(file) && statSync(file).isFile();

/** Finds a script the way Node's older resolver does, and TypeScript sources behind `.js` imports. */
export function findFile(file: string): string | undefined {
  const names = EXTENSIONS.map((extension) => file + extension);
  if (/\.[cm]?js$/.test(file)) names.push(file.replace(/js$/, "ts"));
  return names.find(isFile);
}
