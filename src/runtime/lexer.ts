// A small SQL lexer for the guard. It splits a statement into names, parameters, numbers, strings and
// single punctuation characters, and skips white space and comments, so that the guard can find routine
// calls and leading keywords without being fooled by a name inside a string literal or a comment.
//
// It reads what PostgreSQL's lexer reads, which covers the other engines' simpler rules:
// - 'single-quoted' strings with '' for a quote. A backslash is an ordinary character, as it is when
//   standard_conforming_strings is on (the PostgreSQL adapter pins it on). E'...' strings take backslash
//   escapes, and U&'...' strings are skipped like plain ones.
// - quoted identifiers in the card's quote character, with the closing character doubled for itself.
//   PostgreSQL's U&"..." identifiers are decoded, with their UESCAPE clause when they have one, so that a
//   name spelled with escapes compares as the name it means.
// - -- comments to the end of the line, and /* */ comments, which nest.
// - dollar-quoted strings ($$...$$ and $tag$...$tag$), only when the options ask for them.
//
// Positions are never exposed: the lexer works in JavaScript string indexes internally and returns tokens only.

export type Token =
  | {
      kind: "word";
      text: string;
      quoted: boolean /** Internal: a U&"..." name not yet decoded. */;
      unicode?: boolean;
    }
  | { kind: "string"; text: string }
  | { kind: "param" }
  | { kind: "number" }
  | { kind: "punct"; text: string };

export interface LexOptions {
  /** The engine's identifier quote: '"', '`' or '['. */
  quote: '"' | "`" | "[";
  /** Recognize PostgreSQL's dollar-quoted strings. */
  dollarQuotes: boolean;
}

// PostgreSQL lets a name start with a letter, an underscore or any character above 0x7F, and continue with
// digits and $ too. Both halves of a surrogate pair are above 0x7F, so a character outside the BMP is a name character.
const NAME_START = /[A-Za-z_]|[\u0080-\uffff]/;
// PostgreSQL's white space, and nothing more. JavaScript's \s also matches characters above 0x7F, such as
// U+00A0, which PostgreSQL reads as name characters: skipping one would let a "$" after it open a dollar
// quote here where PostgreSQL reads a name, and the "string" could then hide a real call.
const WHITE_SPACE = /[ \t\n\r\f\v]/;
const NAME_PART = /[A-Za-z0-9_$]|[\u0080-\uffff]/;
// A dollar quote's tag is a name without $.
const DOLLAR_TAG =
  /\$(?:(?:[A-Za-z_]|[\u0080-\uffff])(?:[A-Za-z0-9_]|[\u0080-\uffff])*)?\$/y;
const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
/** The match of a sticky expression at index i, or null. */
const at = (re: RegExp, text: string, i: number) => {
  re.lastIndex = i;
  return re.exec(text)?.[0] ?? null;
};

/** Split a statement into tokens. Unterminated strings, identifiers and comments run to the end of the text. */
export function lex(text: string, options: LexOptions): Token[] {
  return scan(text, options).tokens;
}

/** Whether the statement ends inside a string, a quoted name or a /* comment that it never closes. */
export function endsOpen(text: string, options: LexOptions): boolean {
  return scan(text, options).open;
}

function scan(
  text: string,
  options: LexOptions,
): { tokens: Token[]; open: boolean } {
  const tokens: Token[] = [];
  const close = options.quote === "[" ? "]" : options.quote;
  let i = 0;
  let open = false;

  /** Read a literal whose closing character is `end`, doubled for itself, from the index after its opening. */
  const quoted = (end: string, backslash: boolean): string => {
    let out = "";
    while (i < text.length) {
      const ch = text[i]!;
      if (backslash && ch === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
      } else if (ch === end && text[i + 1] === end) {
        out += end;
        i += 2;
      } else if (ch === end) {
        i++;
        return out;
      } else {
        out += ch;
        i++;
      }
    }
    open = true;
    return out;
  };

  while (i < text.length) {
    const ch = text[i]!;
    if (WHITE_SPACE.test(ch)) {
      i++;
    } else if (text.startsWith("--", i)) {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (text.startsWith("/*", i)) {
      let depth = 0;
      while (i < text.length) {
        if (text.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (text.startsWith("*/", i)) {
          depth--;
          i += 2;
          if (depth === 0) break;
        } else i++;
      }
      if (depth > 0) open = true;
    } else if (ch === "'") {
      i++;
      tokens.push({ kind: "string", text: quoted("'", false) });
    } else if (ch === options.quote) {
      i++;
      tokens.push({ kind: "word", text: quoted(close, false), quoted: true });
    } else if (ch === '"') {
      // Not this engine's identifier quote: a double-quoted string, as on engines that quote names otherwise.
      i++;
      tokens.push({ kind: "string", text: quoted('"', false) });
    } else if (ch === "$" && options.dollarQuotes && at(DOLLAR_TAG, text, i)) {
      const tag = at(DOLLAR_TAG, text, i)!;
      const end = text.indexOf(tag, i + tag.length);
      if (end < 0) open = true;
      tokens.push({
        kind: "string",
        text: text.slice(i + tag.length, end < 0 ? text.length : end),
      });
      i = end < 0 ? text.length : end + tag.length;
    } else if (ch === "$" && /[0-9]/.test(text[i + 1] ?? "")) {
      i++;
      while (/[0-9]/.test(text[i] ?? "")) i++;
      tokens.push({ kind: "param" });
    } else if (
      /[0-9]/.test(ch) ||
      (ch === "." && /[0-9]/.test(text[i + 1] ?? ""))
    ) {
      i += at(NUMBER, text, i)!.length;
      tokens.push({ kind: "number" });
    } else if (NAME_START.test(ch)) {
      const start = i;
      while (i < text.length && NAME_PART.test(text[i]!)) i++;
      const word = text.slice(start, i);
      const next = text[i];
      if (/^[eE]$/.test(word) && next === "'") {
        i++;
        tokens.push({ kind: "string", text: quoted("'", true) });
      } else if (/^[bBxXnN]$/.test(word) && next === "'") {
        i++;
        tokens.push({ kind: "string", text: quoted("'", false) });
      } else if (/^[uU]$/.test(word) && next === "&" && text[i + 1] === "'") {
        i += 2;
        tokens.push({ kind: "string", text: quoted("'", false) });
      } else if (/^[uU]$/.test(word) && next === "&" && text[i + 1] === '"') {
        i += 2;
        const raw = quoted('"', false);
        tokens.push({ kind: "word", text: raw, quoted: true, unicode: true });
      } else tokens.push({ kind: "word", text: word, quoted: false });
    } else {
      tokens.push({ kind: "punct", text: ch });
      i++;
    }
  }
  return { tokens: decodeUnicodeNames(tokens), open };
}

/**
 * Decode each U&"..." name, with the escape character of a UESCAPE 'c' clause that follows it, or with
 * a backslash. The clause's two tokens are removed. A malformed escape is left as written; PostgreSQL
 * refuses such a statement anyway.
 */
function decodeUnicodeNames(tokens: Token[]): Token[] {
  const out: Token[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind !== "word" || !t.unicode) {
      out.push(t);
      continue;
    }
    let escapeChar = "\\";
    const a = tokens[k + 1];
    const b = tokens[k + 2];
    if (
      a?.kind === "word" &&
      !a.quoted &&
      a.text.toUpperCase() === "UESCAPE" &&
      b?.kind === "string"
    ) {
      escapeChar = b.text;
      k += 2;
    }
    out.push({
      kind: "word",
      text: decodeEscapes(t.text, escapeChar),
      quoted: true,
    });
  }
  return out;
}

function decodeEscapes(raw: string, escapeChar: string): string {
  if (escapeChar.length !== 1) return raw;
  let out = "";
  for (let i = 0; i < raw.length; ) {
    if (raw[i] !== escapeChar) {
      out += raw[i++];
      continue;
    }
    if (raw[i + 1] === escapeChar) {
      out += escapeChar;
      i += 2;
      continue;
    }
    const long = raw[i + 1] === "+";
    const hex = long ? raw.slice(i + 2, i + 8) : raw.slice(i + 1, i + 5);
    if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== (long ? 6 : 4)) {
      out += raw[i++];
      continue;
    }
    const cp = parseInt(hex, 16);
    out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    i += long ? 8 : 5;
  }
  return out;
}

/**
 * A routine call: a name, optionally qualified, followed by "(" after optional white space or comments; or
 * any name after a ".", because PostgreSQL reads "(arg).fname" as the call "fname(arg)" when fname is a
 * function of one argument (attribute notation), with no parenthesis after the name.
 */
export interface RoutineCall {
  /** The parts of the name, the routine's own name last. */
  parts: { text: string; quoted: boolean }[];
}

/**
 * Every routine call in a list of tokens, in order. A qualified name counts at each of its parts after the
 * first, so "a.b.f(" gives "a.b" and "a.b.f": a column or table that shares a listed routine's name is
 * refused too, which costs little and closes attribute notation whatever stands before the dot.
 */
export function routineCalls(tokens: Token[]): RoutineCall[] {
  const calls: RoutineCall[] = [];
  const isPunct = (t: Token | undefined, text: string) =>
    t?.kind === "punct" && t.text === text;
  for (let k = 0; k < tokens.length; k++) {
    const last = tokens[k]!;
    if (
      last.kind !== "word" ||
      !(isPunct(tokens[k + 1], "(") || isPunct(tokens[k - 1], "."))
    )
      continue;
    const parts = [{ text: last.text, quoted: last.quoted }];
    let j = k;
    while (j >= 2) {
      const prev = tokens[j - 2]!;
      if (!isPunct(tokens[j - 1], ".") || prev.kind !== "word") break;
      parts.unshift({ text: prev.text, quoted: prev.quoted });
      j -= 2;
    }
    calls.push({ parts });
  }
  return calls;
}

/**
 * The leading keywords of each statement in the tokens: the unquoted names at the start, and again after
 * each semicolon, up to the first token that is not an unquoted name. In upper case.
 */
export function leadingKeywords(tokens: Token[]): string[][] {
  const out: string[][] = [];
  let current: string[] | null = [];
  for (const t of tokens) {
    if (t.kind === "punct" && t.text === ";") {
      if (current?.length) out.push(current);
      current = [];
    } else if (current && t.kind === "word" && !t.quoted) {
      current.push(t.text.toUpperCase());
    } else {
      if (current?.length) out.push(current);
      current = null;
    }
  }
  if (current?.length) out.push(current);
  return out;
}
