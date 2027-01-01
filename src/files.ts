import path from "node:path";
import picomatch from "picomatch";
import { relative } from "./paths.js";

/** The files tracked by Git, with fast pattern matching for large repos. */
export class TrackedFiles {
  private all: Set<string>;
  private found = new Map<string, string[]>();
  private names = new Map<string, string[]>();

  constructor(
    private root: string,
    /** Relative to the root, with forward slashes. */
    private files: string[],
  ) {
    this.all = new Set(files);
    for (const file of files) {
      const name = path.posix.basename(file);
      const same = this.names.get(name);
      if (same) same.push(file);
      else this.names.set(name, [file]);
    }
  }

  has(absolute: string): boolean {
    return this.all.has(relative(this.root, absolute));
  }

  named(name: string): string[] {
    return this.names.get(name) ?? [];
  }

  hasFolder(absolute: string): boolean {
    return this.inFolder(absolute).length > 0;
  }

  /** Files at any depth in this folder, relative to the root. */
  inFolder(absolute: string): string[] {
    const prefix = this.prefix(absolute);
    return prefix === undefined ? [] : this.files.filter((file) => file.startsWith(prefix));
  }

  /** Files matching a pattern that is written relative to `cwd`. Returns paths relative to the root. */
  match(pattern: string, cwd: string): string[] {
    const segments = pattern.split("/");
    const firstGlob = segments.findIndex((segment) => /[*?{}[\]()!]/.test(segment));
    if (firstGlob < 0) {
      const file = path.resolve(cwd, pattern);
      return this.has(file) ? [relative(this.root, file)] : [];
    }
    // Only look inside the folder before the first wildcard.
    const fixed = segments.slice(0, firstGlob).join("/");
    const prefix = this.prefix(pattern.startsWith("/") ? fixed || "/" : path.resolve(cwd, fixed));
    if (prefix === undefined) return [];
    const rest = segments.slice(firstGlob).join("/");
    const key = `${prefix}\0${rest}`;
    let found = this.found.get(key);
    if (!found) {
      const match = picomatch(rest);
      found = this.files.filter((file) => file.startsWith(prefix) && match(file.slice(prefix.length)));
      this.found.set(key, found);
    }
    return found;
  }

  /** Undefined for folders outside the repo. */
  private prefix(folder: string): string | undefined {
    const rel = relative(this.root, folder);
    if (rel === ".") return "";
    return rel === ".." || rel.startsWith("../") || path.isAbsolute(rel) ? undefined : `${rel}/`;
  }
}
