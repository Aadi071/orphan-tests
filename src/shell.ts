/**
 * A small reader for the shell text found in CI steps and package scripts.
 * It splits text into commands. It does not try to run or fully understand shell.
 */

/** Wraps text whose value is only known when CI runs, such as `${{ inputs.x }}`. */
const MARK = "\u0000";

/** Comes before a `*` or `?` that is not quoted, which the shell itself expands. */
const GLOB = "\u0001";

/** True when part of the word is only known when CI runs. */
export const isUnresolved = (word: string): boolean => word.includes(MARK);
/** True when the shell would replace this word with matching file names. */
export const isShellGlob = (word: string): boolean => word.includes(GLOB);
export const withoutGlobMarks = (word: string): string => word.replaceAll(GLOB, "");
export const showWord = (word: string): string => withoutGlobMarks(word.replaceAll(MARK, ""));

type Part = { text: string } | { variable: string; quoted: boolean } | { array: string } | { unknown: string };
export type Word = Part[];
export type ShellItem =
  | { type: "command"; words: Word[] }
  | { type: "open" }
  | { type: "close" }
  | { type: "array"; name: string; append: boolean; words: Word[] }
  | { type: "function"; name: string };

const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "time"]);
const CLOSERS = new Set(["fi", "done", "esac", "}", ";;"]);

export function parseShell(source: string): ShellItem[] {
  const text = source.replace(/\r\n/g, "\n");
  const items: ShellItem[] = [];
  let words: Word[] = [];
  let word: Word | undefined;
  /** Heredocs whose text starts on the next line. `from` is where the commands of this line start. */
  let heredocs: { end: string; from: number }[] = [];
  /** The file after `<`, and the files that `cat` passes on through a pipe. */
  let input: Word | undefined;
  let piped: Word[] = [];
  /** Commands inside `$(...)`, which run before the command around them. */
  let nested: ShellItem[] = [];
  let depth = 0;
  /** Inside `[[ ... ]]`, where `&&`, `(` and `<` are part of the condition. */
  let inTest = false;
  /** How many `case` blocks are open, and whether a pattern such as `a | b)` comes next. */
  let cases = 0;
  let inPattern = false;
  let i = 0;

  const add = (part: Part): void => {
    word ??= [];
    const last = word.at(-1);
    if ("text" in part && last && "text" in last) last.text += part.text;
    else word.push(part);
  };
  const endWord = (): void => {
    if (word) {
      const text = literal(word);
      if (text === "[[" && words.every((w) => KEYWORDS.has(literal(w) ?? ""))) inTest = true;
      else if (text === "]]") inTest = false;
      words.push(word);
      if (inPattern && text === "esac") {
        inPattern = false;
        cases--;
        words = [];
      } else if (text === "in" && words.some((w) => literal(w) === "case")) {
        inPattern = true;
        cases++;
        words = [];
      }
    }
    word = undefined;
  };
  const substitute = (inner: string): void => {
    nested.push({ type: "open" }, ...parseShell(inner), { type: "close" });
  };
  /** Never drop the rest of a script silently because a bracket was not understood. */
  const unreadable = (rest: string): void => {
    nested.push({ type: "command", words: [[{ unknown: rest.slice(0, 80) }]] });
  };
  const endCommand = (pipe = false): void => {
    endWord();
    while (words[0] && KEYWORDS.has(literal(words[0]) ?? "")) words.shift();
    const first = words[0] && literal(words[0]);
    items.push(...nested);
    nested = [];
    if (first === "function" && words[1]) {
      items.push({ type: "function", name: literal(words[1]) ?? "" });
      words = [];
    }
    if (words.length && !CLOSERS.has(first ?? "") && first !== "for" && first !== "case") {
      const files = input ? [input] : piped;
      items.push(...withInput(words, files).map((line): ShellItem => ({ type: "command", words: line })));
      const named = words.slice(1).filter((w) => !literal(w)?.startsWith("-"));
      piped = pipe && first === "cat" ? (named.length ? named : files) : [];
    }
    words = [];
    input = undefined;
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
      if (end < 0) unreadable(rest);
      else if (!rest.startsWith("$((")) substitute(text.slice(i + 2, end - 1));
      const stop = end < 0 ? text.length : end;
      add({ unknown: text.slice(i, stop) });
      i = stop;
      return;
    }
    const array = /^\$\{(\w+)\[[@*]\]\}/.exec(rest);
    if (array) {
      add({ array: array[1]! });
      i += array[0].length;
      return;
    }
    const simple = /^\$(?:\{(\w+)\}|([A-Za-z_]\w*))/.exec(rest);
    if (simple) {
      add({ variable: (simple[1] ?? simple[2])!, quoted });
      i += simple[0].length;
      return;
    }
    if (rest.startsWith("${")) {
      const end = matchParen(text, i + 1, "{", "}");
      const stop = end < 0 ? text.length : end;
      if (end < 0) unreadable(rest);
      add({ unknown: text.slice(i, stop) });
      i = stop;
      return;
    }
    const other = /^\$[\d@*#?!$-]/.exec(rest);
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
    if (end >= 0) substitute(text.slice(i + 1, end));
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
    } else if (inTest && /[\n;&|()<>]/.test(c)) {
      endWord();
      // After `]]` this character ends the command, so it is read again.
      if (inTest) i++;
    } else if (inPattern && /[\n;|()]/.test(c)) {
      endWord();
      // `esac` closes the block, so this character ends a normal command.
      if (!inPattern) continue;
      words = [];
      if (c === ")") inPattern = false;
      i++;
    } else if (c === "#" && !word) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "\n") {
      endCommand();
      i++;
      for (const { end, from } of heredocs) {
        const start = i;
        let bodyEnd = i;
        while (i < text.length) {
          const stop = text.indexOf("\n", i);
          const line = text.slice(i, stop < 0 ? text.length : stop);
          i = stop < 0 ? text.length : stop + 1;
          if (line.trim() === end) break;
          bodyEnd = i;
        }
        feedShell(items.slice(from), text.slice(start, bodyEnd));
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
          heredocs.push({ end: tag[1]!, from: items.length });
          i += tag[0].length;
        }
      } else if (!/&\d?-?\s*$/.test(operator) || operator.startsWith("&")) {
        const stop = skipTarget(text, i);
        const target = operator.trim() === "<" ? parseShell(text.slice(i, stop)).at(-1) : undefined;
        if (target?.type === "command") input = target.words[0];
        i = stop;
      }
    } else if (c === ";" || c === "|" || c === "&") {
      endCommand(c === "|" && next !== "|");
      if (cases > 0 && text.startsWith(";;", i)) {
        inPattern = true;
        i++;
      }
      i++;
    } else if (c === "(" && !word && next === "(") {
      // Arithmetic, such as `(( count > 1 ))`.
      const end = matchParen(text, i);
      if (end < 0) unreadable(text.slice(i));
      i = end < 0 ? text.length : end;
    } else if (c === "(" && word && /^\w+\+?=$/.test(literal(word) ?? "")) {
      const name = literal(word)!;
      const end = matchParen(text, i);
      if (end < 0) unreadable(text.slice(i));
      const inner = end < 0 ? [] : parseShell(text.slice(i + 1, end - 1));
      nested.push({
        type: "array",
        name: name.replace(/\+?=$/, ""),
        append: name.endsWith("+="),
        words: inner.flatMap((item) => (item.type === "command" ? item.words : [])),
      });
      word = undefined;
      i = end < 0 ? text.length : end;
    } else if (c === "(" && word && !words.length && /^\(\s*\)/.test(text.slice(i))) {
      // The body follows as ordinary commands, so a later call adds nothing new.
      nested.push({ type: "function", name: literal(word) ?? "" });
      word = undefined;
      i = text.indexOf(")", i) + 1;
    } else if (c === "(" && !word) {
      endCommand();
      items.push({ type: "open" });
      depth++;
      i++;
    } else if (c === ")" && depth === 0) {
      // The end of a pattern in a `case` block.
      words = [];
      word = undefined;
      i++;
    } else if (c === ")") {
      endCommand();
      items.push({ type: "close" });
      depth--;
      i++;
    } else if (c === "*" || c === "?") {
      add({ text: GLOB + c });
      i++;
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else {
      add({ text: c });
      i++;
    }
  }
  if (inTest) endWord();
  if (inTest) unreadable(source);
  endCommand();
  return items;
}

/** Where the options of a shell start when it reads its commands from its input, or -1. */
function shellOptions(words: Word[]): number {
  const line = words.map((word) => literal(word) ?? "");
  const at = line.findIndex((word) => /^(.*\/)?(ba|z)?sh$/.test(word));
  const rest = line.slice(at + 1);
  return at >= 0 && (rest.includes("-s") || rest.every((word) => /^-(?!\w*c$)|^pipefail$/.test(word))) ? at + 1 : -1;
}

/** `bash < x.sh` and `cat x.sh | bash` run the file, the same as `bash x.sh`. */
function withInput(words: Word[], files: Word[]): Word[][] {
  const start = shellOptions(words);
  if (start < 0 || !files.length) return [words];
  const flag = words.findIndex((word, i) => i >= start && literal(word) === "-s");
  const at = flag < 0 ? words.length : flag;
  // Several files run as one script. `-s` keeps them from being followed one by one.
  const several: Word[] = files.length > 1 ? [[{ text: "-s" }]] : [];
  return files.map((file) => [...words.slice(0, at), ...several, file, ...words.slice(at + 1)]);
}

/** A shell that reads its commands from a heredoc runs them, the same as with `-c`. */
function feedShell(items: ShellItem[], body: string): void {
  for (const item of items) {
    if (item.type !== "command") continue;
    const start = shellOptions(item.words);
    if (start < 0) continue;
    item.words.splice(start, 0, [{ text: "-c" }], [{ text: body }]);
    return;
  }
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

/** `open` is the index of the opening bracket. Returns the index after its partner, or -1. */
function matchParen(text: string, open: number, opening = "(", closing = ")"): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "'") {
      const end = text.indexOf(c, i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") i++;
        else if (text.startsWith("$(", i)) {
          const end = matchParen(text, i + 1);
          if (end < 0) return -1;
          i = end - 1;
        }
      }
    } else if (c === "#" && /\s/.test(text[i - 1] ?? "") && opening === "(") {
      const end = text.indexOf("\n", i);
      if (end < 0) return -1;
      i = end;
    } else if (c === opening) depth++;
    else if (c === closing && --depth === 0) return i + 1;
  }
  return -1;
}

export function literal(word: Word): string | undefined {
  return word.every((part) => "text" in part) ? withoutGlobMarks(word.map((p) => (p as { text: string }).text).join("")) : undefined;
}

export const textWord = (text: string): Word => {
  const parts = text.split(MARK); // Odd entries are the unresolved ones.
  return parts.map((part, i) => (i % 2 ? { unknown: part } : { text: part }));
};

/** Fill in known variables. An unquoted variable can become several words, or none. */
export function evaluate(word: Word, env: Record<string, string>, arrays: Record<string, string[] | undefined> = {}): string[] {
  const out: string[] = [];
  let current: string | undefined;
  for (const part of word) {
    if ("text" in part) current = (current ?? "") + part.text;
    else if ("unknown" in part) current = (current ?? "") + MARK + part.unknown + MARK;
    else if ("array" in part) {
      const values = arrays[part.array];
      if (!values) current = `${current ?? ""}${MARK}\${${part.array}[@]}${MARK}`;
      else {
        values.forEach((value, i) => {
          if (i > 0) {
            out.push(current ?? "");
            current = undefined;
          }
          current = (current ?? "") + value;
        });
      }
    }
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
