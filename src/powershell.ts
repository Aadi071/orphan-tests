import type { ShellItem, Word } from "./shell.js";

/** Statements that never start with a program. */
const SKIP = new Set(["throw", "function", "param", "using", "class", "enum", "filter", "break", "continue", "exit", "trap", "in"]);
const PREFIX = new Set(["if", "elseif", "else", "foreach", "for", "while", "until", "do", "try", "catch", "finally", "switch", "return", "begin", "process", "end"]);

/**
 * Finds the programs that a PowerShell script starts. Brackets and braces only
 * separate statements here, because the value of an expression does not matter.
 */
export function parsePowerShell(source: string): ShellItem[] {
  const text = source
    .replace(/\r\n/g, "\n")
    .replace(/<#[\s\S]*?#>/g, "")
    .replace(/`\n/g, " ")
    .replace(/@(["'])\n[\s\S]*?\n\s*\1@/g, "''");
  const items: ShellItem[] = [];
  let words: { word: Word; quoted: boolean }[] = [];
  let word: Word | undefined;
  let quoted = false;

  const endWord = (): void => {
    if (word) words.push({ word, quoted });
    word = undefined;
    quoted = false;
  };
  const endStatement = (): void => {
    endWord();
    const statement = words;
    words = [];
    const start = (): string => plain(statement[0]?.word);
    while (statement.length && PREFIX.has(start().toLowerCase())) statement.shift();
    if (/^\$/.test(start()) && /^[+-]?=$/.test(plain(statement[1]?.word))) statement.splice(0, 2);
    if (!statement.length) return;
    if (start() === "&" || start() === ".") statement.shift();
    // Anything else that starts like a value is an expression.
    else if (statement[0]!.quoted || !/^[A-Za-z_./\\~]/.test(start()) || /^\.\w+$/.test(start())) return;
    if (!statement.length || SKIP.has(start().toLowerCase())) return;
    items.push({ type: "command", words: statement.map((entry) => entry.word) });
  };
  const add = (value: string): void => {
    word ??= [];
    word.push(...parts(value));
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== c) end += c === '"' && text[end] === "`" ? 2 : 1;
      const inner = text.slice(i + 1, end);
      if (!word) quoted = true;
      if (c === '"') add(inner);
      else (word ??= []).push({ text: inner.replaceAll("\\", "/") });
      if (!inner) word ??= [];
      i = end;
    } else if (c === "#" && !word) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (text.startsWith("${{", i)) {
      const end = text.indexOf("}}", i);
      const stop = end < 0 ? text.length : end + 2;
      add(text.slice(i, stop));
      i = stop - 1;
    } else if (c === "&" && text[i + 1] !== "&" && !word && !words.length) {
      words.push({ word: [{ text: "&" }], quoted: false });
    } else if (/[\n;|{}()&]/.test(c)) {
      endStatement();
    } else if (/\s/.test(c)) {
      endWord();
    } else if (c === ">" || (/\d/.test(c) && !word && text[i + 1] === ">")) {
      endWord();
      const target = /^\d?>>?(&\d|\s*[^\s;|]+)/.exec(text.slice(i));
      i += (target?.[0].length ?? 1) - 1;
    } else {
      const run = /^(?:\$\{?[\w:]+\}?|[^\s;|{}()&'"$>]+|.)/.exec(text.slice(i))![0];
      add(run);
      i += run.length - 1;
    }
  }
  endStatement();
  return items;
}

/** Split `a$env:B/c` into text and variables. */
function parts(value: string): Word {
  const out: Word = [];
  let last = 0;
  for (const match of value.matchAll(/\$\{\{[\s\S]*?\}\}|\$env:(\w+)|\$\{env:(\w+)\}|\$\{?[\w:]+\}?|\$\(/g)) {
    if (match.index > last) out.push({ text: value.slice(last, match.index).replaceAll("\\", "/") });
    const name = match[1] ?? match[2];
    out.push(name ? { variable: name, quoted: true } : { unknown: match[0] });
    last = match.index + match[0].length;
  }
  if (last < value.length) out.push({ text: value.slice(last).replaceAll("\\", "/") });
  return out;
}

const plain = (word: Word | undefined): string =>
  (word ?? []).map((part) => ("text" in part ? part.text : "variable" in part ? `$${part.variable}` : "unknown" in part ? part.unknown : "")).join("");
