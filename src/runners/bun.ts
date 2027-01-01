import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TrackedFiles } from "../files.js";
import { isInside, realpath, relative } from "../paths.js";
import type { RunnerPlugin } from "../types.js";

/** Options that do not change which files run. Some of these only shrink one run. */
const ALONE =
  /^(--bail|--isolate|--no-isolate|--parallel|--coverage|--todo|--only|--pass-with-no-tests|--concurrent|--randomize|--dots|--only-failures|-u|--update-snapshots|--no-orphans|--smol|--bun|--silent|--no-env-file|--watch|--hot)$/;
const VALUE =
  /^(--timeout|--rerun-each|-t|--test-name-pattern|--reporter|--reporter-outfile|--coverage-reporter|--coverage-dir|--shard|--preload|-r|--env-file|--define|-d|--conditions|--tsconfig-override|--jsx-(import-source|factory|fragment))$/;
/** Older versions of Bun do not know these, and then read the next word as a file filter. So Bun gets to see them. */
const PASSED_ON = /^(--path-ignore-patterns|--retry|--seed|--max-concurrency|--parallel-delay|--reporter-junit-suites)$/;
/** The same, but these would fail or write files. They are only safe when written with `=`. */
const INLINE_ONLY = /^(--require|--import|--timings|--environment|--globals|--external)$/;

const SCRIPT = /\.[cm]?[jt]sx?$/;
const MARK = "@orphan-tests:";
const TIMEOUT = 120_000;
const WRITES = 64;

/**
 * Bun cannot list its test files without running them. So this gives the real `bun test` a temporary copy of the
 * repo in which every file only prints its own name. Bun picks the files, and no code of the repo runs.
 */
export function bunTest(root: string, tracked: TrackedFiles): RunnerPlugin {
  return {
    name: "bun",

    parse([program, verb, ...words], cwd) {
      if (program !== "bun" || verb !== "test") return null;
      const call = { runner: "bun", cwd };
      if (words.some((word) => /^(--help|-h)$/.test(word))) return { ...call, args: [], runsNothing: true };
      const args: string[] = [];
      for (let i = 0; i < words.length; i++) {
        const word = words[i]!;
        if (word === "--") {
          args.push(...words.slice(i));
          break;
        }
        if (!word.startsWith("-")) {
          args.push(word);
          continue;
        }
        const [flag] = word.split("=", 1) as [string];
        const inline = word.includes("=");
        if (PASSED_ON.test(flag)) {
          args.push(word);
          if (!inline && words[i + 1] !== undefined) args.push(words[++i]!);
        } else if (VALUE.test(flag)) {
          if (!inline) i++;
        } else if (!ALONE.test(flag) && !(inline && INLINE_ONLY.test(flag))) {
          const problem = flag === "--changed" ? "bun test --changed picks files from the changes in a commit" : `bun test option ${flag} is not supported`;
          return { ...call, args: [], problem };
        }
      }
      return { ...call, args };
    },

    async listFiles({ cwd, args, env }) {
      if (env?.BUN_OPTIONS) throw new Error("BUN_OPTIONS can change which files Bun runs");
      const bun = findBun(cwd);
      const copy = realpath(await mkdtemp(path.join(tmpdir(), "orphan-tests-")));
      const inCopy = (file: string): string => {
        if (!isInside(root, file)) throw new Error(`${file} is outside the repo`);
        return path.join(copy, path.relative(root, file));
      };
      const run = (words: string[]): Promise<Output> => runBun(bun, words, inCopy(cwd));
      try {
        await mkdir(inCopy(cwd), { recursive: true });
        checkVersion((await run(["--version"])).stdout.trim(), pinnedVersions(root, cwd, tracked));

        // Bun only reads the config in the folder it runs in. Its preload scripts stay out of the copy.
        const folders = [cwd];
        const configFile = path.join(cwd, "bunfig.toml");
        if (existsSync(configFile)) {
          const { root: start, pathIgnorePatterns: ignored } = await readConfig(configFile, run);
          const lines = ["[test]"];
          if (start !== undefined) {
            lines.push(`root = ${JSON.stringify(start)}`);
            folders.push(path.resolve(cwd, start));
          }
          if (ignored !== undefined) lines.push(`pathIgnorePatterns = ${JSON.stringify(ignored)}`);
          await writeFile(path.join(inCopy(cwd), "bunfig.toml"), lines.join("\n"));
        }

        const named = args.filter((word) => /^\.{0,2}[\\/]|^\.\.?$/.test(word) || path.isAbsolute(word)).map((word) => path.resolve(cwd, word));
        named.forEach(inCopy); // Bun must not look outside the copy.
        for (const folder of [...folders, ...named.filter((file) => tracked.hasFolder(file))]) await mkdir(inCopy(folder), { recursive: true });
        await writeStubs(stubbedFiles(root, tracked, [...folders, ...named], named), copy);

        const words = args.map((word) => (path.isAbsolute(word) ? inCopy(word) : word));
        const { stdout, stderr } = await run(["test", ...words]);
        const files = new Set(stdout.split("\n").flatMap((line) => (line.startsWith(MARK) ? [line.slice(MARK.length).trim()] : [])));
        // Without the closing summary, Bun may have stopped before the last file.
        const ran = /^Ran \d+ tests? across (\d+) files?\./m.exec(`${stdout}\n${stderr}`);
        if (!ran) {
          if (!files.size && /did not match any test files|had no matches|\b0 test files matching/.test(stderr)) return [];
          throw new Error(/^error: .*/m.exec(stderr)?.[0].slice(0, 300) ?? "bun test did not finish");
        }
        // Some versions count a file twice when two arguments name it.
        if (files.size < Number(ran[1]) && args.length < 2) throw new Error("bun test did not name all of its files");
        return [...files].map((file) => path.join(root, file));
      } finally {
        await rm(copy, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  };
}

/** Every file that Bun could take for a test, and the files that the command names. */
function stubbedFiles(root: string, tracked: TrackedFiles, folders: string[], named: string[]): Set<string> {
  const found = new Set<string>();
  for (const folder of folders) {
    for (const file of tracked.inFolder(folder)) if (SCRIPT.test(file) && /test|spec/i.test(path.posix.basename(file))) found.add(file);
  }
  for (const file of named) {
    // `./a` can also mean `./a.ts` or `./a/index.ts`.
    const name = relative(root, file);
    for (const other of tracked.inFolder(path.dirname(file))) {
      if (SCRIPT.test(other) && (other === name || other.startsWith(`${name}.`) || other.startsWith(`${name}/index.`))) found.add(other);
    }
  }
  return found;
}

async function writeStubs(files: Set<string>, copy: string): Promise<void> {
  const all = [...files];
  await Promise.all([...new Set(all.map((file) => path.dirname(file)))].map((folder) => mkdir(path.join(copy, folder), { recursive: true })));
  for (let i = 0; i < all.length; i += WRITES) {
    await Promise.all(all.slice(i, i + WRITES).map((file) => writeFile(path.join(copy, file), `console.log(${JSON.stringify(`\n${MARK}${file}`)});\n`)));
  }
}

/** The installed Bun: from `node_modules` if the project has it there, else from PATH. */
function findBun(cwd: string): string {
  const inModules = (folder: string): string | undefined => {
    const file = path.join(folder, "node_modules", "bun", "bin", "bun.exe"); // It has this name on every system.
    return existsSync(file) ? file : undefined;
  };
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const found = inModules(dir);
    if (found) return found;
    if (path.dirname(dir) === dir) break;
  }
  for (const folder of (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
    const file = path.join(folder, process.platform === "win32" ? "bun.exe" : "bun");
    if (existsSync(file)) return file;
    // `npm install -g bun` on Windows only puts a .cmd file in PATH, next to its node_modules.
    const beside = process.platform === "win32" && existsSync(path.join(folder, "bun.cmd")) ? inModules(folder) : undefined;
    if (beside) return beside;
  }
  throw new Error("bun is not installed");
}

interface Output {
  stdout: string;
  stderr: string;
}

function runBun(bun: string, args: string[], cwd: string): Promise<Output> {
  // Settings such as BUN_OPTIONS could load code or change the list.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^BUN_/i.test(name)));
  return new Promise((resolve, reject) => {
    const options = { cwd, env: { ...env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0" }, timeout: TIMEOUT, maxBuffer: 1 << 28, windowsHide: true };
    execFile(bun, args, options, (error, stdout, stderr) => {
      if (error?.killed) reject(new Error(`gave no answer after ${TIMEOUT / 1000} seconds`));
      // A number is an exit code, and Bun also fails when nothing matches. The caller reads the output.
      else if (error && typeof error.code !== "number") reject(new Error(`bun could not be started: ${error.message}`));
      else resolve({ stdout, stderr });
    });
  });
}

async function readConfig(file: string, run: (words: string[]) => Promise<Output>): Promise<{ root?: string; pathIgnorePatterns?: string | string[] }> {
  const text = JSON.stringify(readFileSync(file, "utf8"));
  const { stdout } = await run(["-e", `console.log(${JSON.stringify(MARK)} + JSON.stringify(Bun.TOML.parse(${text}).test ?? {}))`]);
  const line = stdout.split("\n").find((part) => part.startsWith(MARK));
  if (!line) throw new Error("bunfig.toml could not be read");
  return JSON.parse(line.slice(MARK.length)) as { root?: string; pathIgnorePatterns?: string | string[] };
}

/** Versions that the repo asks for, such as `1.4.4` or `1.4`. Ranges and `latest` are left out. */
function pinnedVersions(root: string, cwd: string, tracked: TrackedFiles): { version: string; file: string }[] {
  const found: { version: string; file: string }[] = [];
  const look = (file: string, pattern: RegExp): void => {
    if (!existsSync(file)) return;
    for (const [, version] of readFileSync(file, "utf8").matchAll(pattern)) found.push({ version: version!, file: relative(root, file) });
  };
  for (let dir = cwd; isInside(root, dir); dir = path.dirname(dir)) {
    look(path.join(dir, "package.json"), /"packageManager"\s*:\s*"bun@(\d+(?:\.\d+)*)(?=["+])/g);
    look(path.join(dir, ".bun-version"), /^\s*v?(\d+(?:\.\d+)*)\s*$/gm);
    if (path.dirname(dir) === dir) break;
  }
  for (const file of tracked.match(".github/workflows/*.{yml,yaml}", root)) {
    look(path.join(root, file), /^[\s-]*bun-version:\s*["']?v?(\d+(?:\.\d+)*)(?:\.x)?["']?\s*(?:#.*)?$/gm);
  }
  return found;
}

/** Versions of Bun differ in the files they pick, so another version could give a wrong list. */
function checkVersion(installed: string, pinned: { version: string; file: string }[]): void {
  const [major = 0, minor = 0] = installed.split(".").map(Number);
  if (major < 1 || (major === 1 && minor < 1)) throw new Error(`needs Bun 1.1 or newer, found ${installed || "an unknown version"}`);
  const other = pinned.find(({ version }) => !`${installed}.`.startsWith(`${version}.`));
  if (other) throw new Error(`${other.file} asks for Bun ${other.version}, but ${installed} is installed`);
}
