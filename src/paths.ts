import { realpathSync } from "node:fs";
import path from "node:path";

export const toPosix = (p: string): string => p.replaceAll("\\", "/");

export function realpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Path relative to root with forward slashes; "." for the root itself. */
export const relative = (root: string, p: string): string => toPosix(path.relative(root, p)) || ".";

/** One spelling per file, so that paths from different tools can be compared. */
export function pathKey(absolute: string): string {
  const real = toPosix(realpath(absolute));
  return process.platform === "win32" ? real.toLowerCase() : real;
}

export function isInside(folder: string, file: string): boolean {
  const rel = path.relative(folder, file);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
