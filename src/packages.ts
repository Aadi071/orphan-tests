import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { parse } from "yaml";
import { inFixtureFolder } from "./candidates.js";
import { pathKey, relative } from "./paths.js";

export interface Package {
  /** Absolute folder. */
  dir: string;
  /** Relative to the repo root. */
  path: string;
  name: string;
  version: string;
  private: boolean;
  /** For example `yarn@4.19.0`. */
  packageManager: string;
  scripts: Record<string, string>;
  /** Names and version ranges, development dependencies included. */
  dependencies: Record<string, string>;
  workspaces: string[];
}

export class Packages {
  readonly all: Package[] = [];
  private byDir = new Map<string, Package>();

  constructor(root: string, files: string[]) {
    for (const file of files) {
      if (path.posix.basename(file) !== "package.json" || inFixtureFolder(file)) continue;
      const pkg = readPackage(root, path.join(root, path.dirname(file)));
      if (!pkg) continue;
      this.all.push(pkg);
      this.byDir.set(pathKey(pkg.dir), pkg);
    }
  }

  at(dir: string): Package | undefined {
    return this.byDir.get(pathKey(dir));
  }

  /** The package that a command run in this folder belongs to. */
  nearest(dir: string): Package | undefined {
    for (let current = dir; ; current = path.dirname(current)) {
      const pkg = this.at(current);
      if (pkg || path.dirname(current) === current) return pkg;
    }
  }

  /** The closest folder at or above `dir` that declares workspaces. */
  workspaceRoot(dir: string): Package | undefined {
    for (let current = dir; ; current = path.dirname(current)) {
      const pkg = this.at(current);
      if (pkg?.workspaces.length) return pkg;
      if (path.dirname(current) === current) return undefined;
    }
  }

  members(root: Package): Package[] {
    const clean = root.workspaces.map((p) => p.replace(/^(!?)\.\//, "$1").replace(/\/$/, ""));
    const wanted = picomatch(clean.filter((p) => !p.startsWith("!")));
    const refused = clean.filter((p) => p.startsWith("!")).map((p) => picomatch(p.slice(1)));
    return this.all.filter((pkg) => {
      const rel = relative(root.dir, pkg.dir);
      return rel !== "." && !rel.startsWith("..") && wanted(rel) && !refused.some((match) => match(rel));
    });
  }
}

function readPackage(root: string, dir: string): Package | undefined {
  try {
    const data = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8").replace(/^\uFEFF/, "")) as {
      name?: string;
      version?: string;
      private?: boolean;
      packageManager?: string;
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      workspaces?: string[] | { packages?: string[] };
    };
    const declared = Array.isArray(data.workspaces) ? data.workspaces : (data.workspaces?.packages ?? []);
    return {
      dir,
      path: relative(root, dir),
      name: data.name ?? "",
      version: data.version ?? "",
      private: data.private === true,
      packageManager: data.packageManager ?? "",
      scripts: data.scripts ?? {},
      dependencies: { ...data.devDependencies, ...data.optionalDependencies, ...data.dependencies },
      workspaces: [...declared, ...pnpmWorkspaces(dir)],
    };
  } catch {
    return undefined; // Templates often contain package.json files that are not valid JSON.
  }
}

function pnpmWorkspaces(dir: string): string[] {
  const file = path.join(dir, "pnpm-workspace.yaml");
  if (!existsSync(file)) return [];
  const data = parse(readFileSync(file, "utf8")) as { packages?: string[] } | null;
  return data?.packages ?? [];
}
