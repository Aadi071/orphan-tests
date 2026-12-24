/**
 * A small reader for the shell text found in CI steps and package scripts.
 * It splits text into commands. It does not try to run or fully understand shell.
 */

/** Wraps text whose value is only known when CI runs, such as `${{ inputs.x }}`. */
const MARK = "\u0000";

/** True when part of the word is only known when CI runs. */
export const isUnresolved = (word: string): boolean => word.includes(MARK);
export const showWord = (word: string): string => word.replaceAll(MARK, "");

type Part = { text: string } | { variable: string; quoted: boolean } | { unknown: string };
export type Word = Part[];
export type ShellItem = { type: "command"; words: Word[] } | { type: "open" } | { type: "close" };

const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "time"]);
const CLOSERS = new Set(["fi", "done", "esac", "}", ";;"]);

export function parseShell(source: string): ShellItem[] {
  const text = source.replace(/\r\n/g, "\n");
  const items: ShellItem[] = [];
  let words: Word[] = [];
  let word: Word | undefined;
  let heredocs: string[] = [];
  let i = 0;

  const add = (part: Part): void => {
    word ??= [];
    const last = word.at(-1);
    if ("text" in part && last && "text" in last) last.text += part.text;
    else word.push(part);
  };
  const endWord = (): void => {
    if (word) words.push(word);
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    while (words[0] && KEYWORDS.has(literal(words[0]) ?? "")) words.shift();
    const first = words[0] && literal(words[0]);
    if (words.length && !CLOSERS.has(first ?? "") && first !== "for" && first !== "case") {
      items.push({ type: "command", words });
    }
    words = [];
  };

  const readDollar = (quoted: boolean): void => {
    const rest = text.slice(i);
    const expression = /^\$\{\{[\s\S]*?\}\}/.exec(rest);
    if (expression) {
      add({ unknown: expression[0] });
      i += expression[0].length;
      return;
    }
    if (rest.startsWith("$(")) {
      const end = matchParen(text, i + 1);
      add({ unknown: text.slice(i, end) });
      i = end;
      return;
    }
    const simple = /^\$(?:\{(\w+)\}|([A-Za-z_]\w*))/.exec(rest);
    if (simple) {
      add({ variable: (simple[1] ?? simple[2])!, quoted });
      i += simple[0].length;
      return;
    }
    const other = /^\$(?:\{[^}]*\}|[\d@*#?!$-])/.exec(rest);
    if (other) {
      add({ unknown: other[0] });
      i += other[0].length;
      return;
    }
    add({ text: "$" });
    i++;
  };

  const readBackticks = (): void => {
    const end = text.indexOf("`", i + 1);
    const stop = end < 0 ? text.length : end + 1;
    add({ unknown: text.slice(i, stop) });
    i = stop;
  };

  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === "\\" && next === "\n") {
      i += 2;
    } else if (c === "\\" && next !== undefined) {
      add({ text: next });
      i += 2;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      add({ text: text.slice(i + 1, stop) });
      i = stop + 1;
    } else if (c === '"') {
      add({ text: "" });
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && /["\\$`\n]/.test(text[i + 1] ?? "")) {
          if (text[i + 1] !== "\n") add({ text: text[i + 1]! });
          i += 2;
        } else if (text[i] === "$") readDollar(true);
        else if (text[i] === "`") readBackticks();
        else add({ text: text[i++]! });
      }
      i++;
    } else if (c === "$") {
      readDollar(false);
    } else if (c === "`") {
      readBackticks();
    } else if (c === "#" && !word) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "\n") {
      endCommand();
      i++;
      for (const end of heredocs) {
        while (i < text.length) {
          const stop = text.indexOf("\n", i);
          const line = text.slice(i, stop < 0 ? text.length : stop);
          i = stop < 0 ? text.length : stop + 1;
          if (line.trim() === end) break;
        }
      }
      heredocs = [];
    } else if (c === "<" || c === ">" || (c === "&" && next === ">")) {
      const operator = /^(<<<|<<-?|&>>?|[<>]&\d?-?|>>|>\||[<>])[ \t]*/.exec(text.slice(i))![0];
      // `2>file`: the number belongs to the operator.
      if (word && /^\d$/.test(literal(word) ?? "")) word = undefined;
      endWord();
      i += operator.length;
      if (/^<<-?\s*$/.test(operator)) {
        const tag = /^['"]?(\w+)['"]?/.exec(text.slice(i));
        if (tag) {
          heredocs.push(tag[1]!);
          i += tag[0].length;
        }
      } else if (!/&\d?-?\s*$/.test(operator) || operator.startsWith("&")) {
        i = skipTarget(text, i);
      }
    } else if (c === ";" || c === "|" || c === "&") {
      endCommand();
      i++;
    } else if (c === "(" && !word) {
      endCommand();
      items.push({ type: "open" });
      i++;
    } else if (c === ")" && !word?.length) {
      endCommand();
      items.push({ type: "close" });
      i++;
    } else if (c === ")") {
      endCommand();
      items.push({ type: "close" });
      i++;
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else {
      add({ text: c });
      i++;
    }
  }
  endCommand();
  return items;
}

/** Skip a redirect target, including quotes. */
function skipTarget(text: string, start: number): number {
  let i = start;
  while (i < text.length && !/[\s;|&()]/.test(text[i]!)) {
    const quote = text[i];
    if (quote === '"' || quote === "'") {
      const end = text.indexOf(quote, i + 1);
      i = end < 0 ? text.length : end + 1;
    } else if (text.startsWith("${{", i)) {
      const end = text.indexOf("}}", i);
      i = end < 0 ? text.length : end + 2;
    } else i++;
  }
  return i;
}

/** `open` is the index of "(". Returns the index after its partner. */
function matchParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      if (end < 0) return text.length;
      i = end;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

function literal(word: Word): string | undefined {
  return word.every((part) => "text" in part) ? word.map((p) => (p as { text: string }).text).join("") : undefined;
}

export const textWord = (text: string): Word => {
  const parts = text.split(MARK);
  return parts.map((part, i) => (i % 2 ? { unknown: part } : { text: part }));
};

/** Fill in known variables. An unquoted variable can become several words, or none. */
export function evaluate(word: Word, env: Record<string, string>): string[] {
  const out: string[] = [];
  let current: string | undefined;
  for (const part of word) {
    if ("text" in part) current = (current ?? "") + part.text;
    else if ("unknown" in part) current = (current ?? "") + MARK + part.unknown + MARK;
    else {
      const value = env[part.variable];
      if (value === undefined) current = `${current ?? ""}${MARK}$${part.variable}${MARK}`;
      else if (part.quoted || isUnresolved(value)) current = (current ?? "") + value;
      else {
        const pieces = value.split(/\s+/);
        pieces.forEach((piece, i) => {
          if (i > 0) {
            if (current) out.push(current);
            current = undefined;
          }
          if (piece) current = (current ?? "") + piece;
        });
      }
    }
  }
  if (current !== undefined) out.push(current);
  return out;
}

/** Mark `${{ }}` expressions left in a plain string, such as an env value. */
export const markExpressions = (text: string): string => text.replace(/\$\{\{[\s\S]*?\}\}/g, (m) => MARK + m + MARK);
