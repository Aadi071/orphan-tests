import { showSource } from "./analyze.js";
import type { FileResult, Reason, Report, Status } from "./types.js";

export const FORMATS = ["text", "json", "github", "markdown"] as const;
export type Format = (typeof FORMATS)[number];

export function render(report: Report, format: Format, verbose = false): string {
  if (format === "json") return JSON.stringify(report, null, 2);
  if (format === "github") return annotations(report);
  return format === "markdown" ? markdown(report, verbose) : text(report, verbose);
}

export function explainReason(reason: Reason): string {
  switch (reason.code) {
    case "script-never-called":
      return `script never called: "${reason.script}" in ${reason.package === "." ? "package.json" : `${reason.package}/package.json`}`;
    case "no-command-lists-it":
      return "no test command lists it";
    case "unclear-command":
      return `may be run by: ${reason.commands.join("; ")}`;
    case "only-manual-workflow":
      return `only started by hand: ${reason.workflows.join(", ")}`;
    case "ignored-by-config":
      return reason.text;
  }
}

const TITLES: [Status, string][] = [
  ["never-runs", "Never run by CI"],
  ["unconfirmed", "Unconfirmed: a CI command could not be understood"],
  ["manual-only", "Only run by hand"],
];

function text(report: Report, verbose: boolean): string {
  const lines: string[] = [];
  const section = (title: string, rows: string[]): void => {
    // The same command often appears once per matrix entry.
    const unique = [...new Set(rows)];
    if (unique.length) lines.push(`${title} (${unique.length})`, ...unique.map((row) => `  ${row}`), "");
  };
  const titles = verbose ? [...TITLES, ["ignored", "Ignored"] as [Status, string]] : TITLES;
  for (const [status, title] of titles) {
    const files = report.files.filter((file) => file.status === status);
    if (files.length) lines.push(`${title} (${files.length})`, ...grouped(files), "");
  }
  section(
    "Commands that could not be understood",
    report.unclear.map((item) => `${oneLine(item.command)}  [${showSource(item.source)}]: ${item.problem}`),
  );
  if (report.summary.unconfirmed) {
    lines.push('To settle these, add the real test command to "commands" in orphan-tests.config.json,', 'with "replaces" set to the command above.', "");
  }
  section("Warnings", report.warnings);
  if (verbose) {
    section(
      "Test commands",
      report.commands.map((c) => `${oneLine(c.command)}  [${showSource(c.source)}, in ${c.cwd}]: ${c.files} files, ${c.trigger}`),
    );
    section("Notes", report.notes);
    section("Assumed unrelated to tests", report.unrelated.map(oneLine));
  }
  const { summary } = report;
  const parts = (["never-runs", "unconfirmed", "manual-only", "ignored"] as const)
    .filter((status) => summary[status])
    .map((status) => `${summary[status]} ${status}`);
  lines.push(`${report.files.length} test files: ${[`${summary.runs} run in CI`, ...parts].join(", ")}`);
  return lines.join("\n");
}

/** Files that share a reason are listed under it once. */
function grouped(files: FileResult[]): string[] {
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const reason = file.reason ? oneLine(explainReason(file.reason)) : "";
    groups.set(reason, [...(groups.get(reason) ?? []), file.path]);
  }
  return [...groups].flatMap(([reason, paths]) => [`  ${reason}`, ...paths.map((path) => `    ${path}`)]);
}

const oneLine = (value: string): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
};

const escapeData = (value: string): string => value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (value: string): string => escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");

const MARKDOWN_TITLES: [Status, string][] = [
  ["never-runs", "Never run by CI"],
  ["unconfirmed", "Unconfirmed"],
  ["manual-only", "Only run by hand"],
  ["runs", "Run in CI"],
  ["ignored", "Ignored"],
];

/** Escape ordinary Markdown text without changing the underlying report data. */
function markdownText(value: string): string {
  return value.replace(/([\\`*_{}\[\]()#+!|>])/g, "\\$1");
}

/** Use a code-span fence longer than any backtick run in the value. */
function markdownCode(value: string): string {
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  const padding = value.includes("`") || value.startsWith(" ") || value.endsWith(" ") ? " " : "";
  return `${fence}${padding}${value}${padding}${fence}`;
}

function markdown(report: Report, verbose: boolean): string {
  const { summary } = report;
  const lines = [
    "# Orphan tests report",
    "",
    "| Test files | Run in CI | Never run | Unconfirmed | Manual-only | Ignored |",
    "| ---: | ---: | ---: | ---: | ---: | ---: |",
    `| ${report.files.length} | ${summary.runs} | ${summary["never-runs"]} | ${summary.unconfirmed} | ${summary["manual-only"]} | ${summary.ignored} |`,
    "",
  ];

  for (const [status, title] of MARKDOWN_TITLES) {
    const files = report.files.filter((file) => file.status === status);
    if (!files.length) continue;
    lines.push(`## ${title} (${files.length})`, "");
    const groups = new Map<string, string[]>();
    for (const file of files) {
      const reason = file.reason ? explainReason(file.reason) : "";
      groups.set(reason, [...(groups.get(reason) ?? []), file.path]);
    }
    for (const [reason, paths] of groups) {
      if (reason) lines.push(`### ${markdownText(oneLine(reason))}`, "");
      lines.push(...paths.map((file) => `- ${markdownCode(file)}`), "");
    }
  }

  if (report.unclear.length) {
    lines.push("## Commands that could not be understood", "");
    for (const item of report.unclear) {
      lines.push(`- ${markdownCode(oneLine(item.command))} — ${markdownText(item.problem)} (${markdownCode(showSource(item.source))})`);
    }
    lines.push("");
  }
  if (report.warnings.length) {
    lines.push("## Warnings", "", ...report.warnings.map((warning) => `- ${markdownText(oneLine(warning))}`), "");
  }
  if (verbose) {
    if (report.commands.length) {
      lines.push("## Test commands", "");
      for (const command of report.commands) {
        lines.push(`- ${markdownCode(oneLine(command.command))} (${markdownCode(showSource(command.source))}, in ${markdownCode(command.cwd)}): ${command.files} files, ${command.trigger}`);
      }
      lines.push("");
    }
    if (report.notes.length) lines.push("## Notes", "", ...report.notes.map((note) => `- ${markdownText(oneLine(note))}`), "");
    if (report.unrelated.length) lines.push("## Assumed unrelated to tests", "", ...report.unrelated.map((item) => `- ${markdownCode(oneLine(item))}`), "");
  }
  return lines.join("\n").trimEnd();
}

function annotations(report: Report): string {
  const lines: string[] = [];
  const add = (level: string, message: string, file?: string, line?: number): void => {
    const where = file ? ` file=${escapeProperty(file)}${line ? `,line=${line}` : ""}` : "";
    lines.push(`::${level}${where}::${escapeData(message)}`);
  };
  for (const file of report.files) {
    const why = file.reason ? explainReason(file.reason) : "";
    if (file.status === "never-runs") add("error", `CI never runs this test file: ${why}`, file.path);
    if (file.status === "unconfirmed") add("warning", `Could not confirm that CI runs this test file: ${why}`, file.path);
    if (file.status === "manual-only") add("notice", `This test file is ${why}`, file.path);
  }
  for (const item of report.unclear) {
    add("warning", `orphan-tests could not understand "${oneLine(item.command)}": ${item.problem}`, item.source.file, item.source.line);
  }
  for (const warning of report.warnings) add("warning", warning);
  // GitHub shows only a few annotations per step, so the log also holds the full list.
  return [...lines, "", text(report, false)].join("\n");
}
