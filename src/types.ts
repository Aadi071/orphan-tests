/** A command recognised as a call to a supported test runner. */
export interface RunnerCall {
  runner: string;
  /** A wrapper package that supplies its own copy of the runner. */
  resolveFrom?: string;
  /** Absolute folder the command runs in. */
  cwd: string;
  /** Arguments that decide which files are included. */
  args: string[];
  /** Environment variables set by the workflow or the command. Filled in by the core. */
  env?: Record<string, string>;
  /** Set this when the command is ours but its file list cannot be known. */
  problem?: string;
  /** Set this when the command executes no tests, such as `jest --version`. */
  runsNothing?: boolean;
}

export interface RunnerPlugin {
  name: string;
  /** Return null if this is not our command. */
  parse(command: string[], cwd: string): RunnerCall | null;
  /** Absolute paths the runner would execute. Must not run any test. */
  listFiles(call: RunnerCall): Promise<string[]>;
}

export interface Source {
  /** Path relative to the repo root. */
  file: string;
  line?: number;
  /** For example the job name. */
  label?: string;
}

/**
 * - `automatic`: runs without anyone asking for it
 * - `manual`: a person has to start it
 * - `never`: switched off
 */
export type Trigger = "automatic" | "manual" | "never";

/** A piece of shell text that a CI system runs. */
export interface CiCommand {
  run: string;
  /** Absolute folder. */
  cwd: string;
  /** Set this when the folder is only known when CI runs. Use the root as `cwd`. */
  cwdUnknown?: boolean;
  trigger: Trigger;
  source: Source;
  env?: Record<string, string>;
  /** The shell or program that reads `run`. The default is bash. */
  shell?: string;
  /** A condition that was assumed to be true. */
  condition?: string;
  /** Set this when the step may run tests but cannot be read. */
  problem?: string;
}

export interface CiContext {
  /** Absolute repo root. */
  root: string;
  /** Tracked files, relative to the root, with forward slashes. */
  trackedFiles: string[];
}

export interface CiPlugin {
  name: string;
  /** Return every command this CI system runs. Return an empty list if it is not used here. */
  collect(context: CiContext): Promise<CiCommand[]>;
}

export interface Plugin {
  runners?: RunnerPlugin[];
  ci?: CiPlugin[];
}

export interface Config {
  ignore: { path: string; reason: string }[];
  commands: { cwd: string; run?: string; replaces?: string }[];
  candidates: string[];
  plugins: string[];
}

export type Status = "runs" | "manual-only" | "never-runs" | "unconfirmed" | "ignored";

export type Reason =
  | { code: "script-never-called"; package: string; script: string }
  | { code: "no-command-lists-it" }
  /** At most ten commands, the closest folder first. `unclear` in the report has them all. */
  | { code: "unclear-command"; commands: string[] }
  | { code: "only-manual-workflow"; workflows: string[] }
  | { code: "ignored-by-config"; text: string };

export interface FileResult {
  path: string;
  status: Status;
  /** Absent for `runs`. */
  reason?: Reason;
}

export interface CommandInfo {
  command: string;
  /** Relative to the root; "." is the root. */
  cwd: string;
  source: Source;
}

export interface Report {
  version: 1;
  summary: Record<Status, number>;
  files: FileResult[];
  /** Runner commands that were understood, with the number of files each one lists. */
  commands: (CommandInfo & { runner: string; trigger: "automatic" | "manual"; files: number })[];
  /** Commands that may run tests but could not be understood. */
  unclear: (CommandInfo & { problem: string })[];
  /** Commands assumed to have nothing to do with tests. */
  unrelated: string[];
  warnings: string[];
  notes: string[];
}

/** A problem the user has to fix before any answer can be trusted. */
export class SetupError extends Error {
  override name = "SetupError";
}
