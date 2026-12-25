import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { SetupError } from "../types.js";

export type FlagKind = "alone" | "value" | "optional";

/** Remove flags, together with their values. `optional` flags take a value when one follows. */
export function removeFlags(args: string[], kindOf: (flag: string) => FlagKind | undefined): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    const [flag] = word.split("=", 1) as [string];
    const kind = word.startsWith("-") ? kindOf(flag) : undefined;
    if (!kind) kept.push(word);
    else if (kind !== "alone" && !word.includes("=")) {
      const following = args[i + 1];
      if (following !== undefined && (kind === "value" || !following.startsWith("-"))) i++;
    }
  }
  return kept;
}

export interface Installed {
  version: string;
  bin: string;
}

/** Find a program the way Node does: in this folder's node_modules, then upwards. */
export function findInstalled(name: string, cwd: string, packages = [name]): Installed {
  let lockfile: string | undefined;
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const home = packages.map((pkg) => path.join(dir, "node_modules", pkg)).find((folder) => existsSync(path.join(folder, "package.json")));
    if (home) {
      const manifest = path.join(home, "package.json");
      const { version, bin } = JSON.parse(readFileSync(manifest, "utf8")) as {
        version: string;
        bin: string | Record<string, string>;
      };
      return { version, bin: path.join(home, typeof bin === "string" ? bin : bin[name]!) };
    }
    if (existsSync(path.join(dir, ".pnp.cjs"))) {
      throw new SetupError(`${name} cannot be used in ${cwd}: Yarn Plug'n'Play is not supported yet`);
    }
    lockfile ??= ["pnpm-lock.yaml", "yarn.lock", "package-lock.json"].find((file) => existsSync(path.join(dir, file)));
    if (path.dirname(dir) === dir) break;
  }
  const install = { "pnpm-lock.yaml": "pnpm install", "yarn.lock": "yarn install", "package-lock.json": "npm ci" }[lockfile ?? ""];
  throw new SetupError(`${name} is not installed for ${cwd}. Install the dependencies first: ${install ?? "npm install"}`);
}

const TIMEOUT = 120_000;

/** Run a Node program without a shell, so arguments are never interpreted. */
export function runNode(bin: string, args: string[], cwd: string, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: { ...process.env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0", ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill();
    }, TIMEOUT);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (late) reject(new Error(`gave no answer after ${TIMEOUT / 1000} seconds`));
      else if (code === 0) resolve(stdout);
      else reject(new Error(firstError(stderr || stdout) || `exited with code ${code}`));
    });
  });
}

function firstError(output: string): string {
  const lines = output.split("\n").map((line) => line.trim()).filter(Boolean);
  const at = Math.max(0, lines.findIndex((line) => /error/i.test(line) && !/^\W/.test(line)));
  // "Build failed with 1 error:" says nothing without the line after it.
  const text = lines[at]?.endsWith(":") ? lines.slice(at, at + 2).join(" ") : (lines[at] ?? "");
  return text.slice(0, 300);
}
