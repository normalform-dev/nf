// The guard of observe mode: the routines with side effects and the session statements that a source's
// card lists, checked against a statement before it reaches the adapter. See the card's `guard` in
// spec/adapter.d.ts for what each list means.
import type { DialectCard } from "../../spec/adapter.js";
import { leadingKeywords, lex, routineCalls, type Token } from "./lexer.js";

export type Refusal =
  | { kind: "routine"; entry: string }
  | { kind: "statement"; entry: string };

/**
 * The first entry of the card's guard lists that the statement uses, or null.
 *
 * An unquoted name is folded the way the engine folds it, and so is each list entry, so that a list written
 * in lower case also serves an engine that folds to upper case. On an engine that does not fold, an unquoted
 * name compares without regard to case, which refuses more rather than less. A quoted name compares exactly.
 * An unqualified entry matches the routine's own name whatever qualifies it; a qualified entry matches only
 * a call whose last parts are those names.
 */
export function guardRefusal(card: DialectCard, text: string): Refusal | null {
  const { sideEffectRoutines, sessionStatements } = card.guard;
  if (!sideEffectRoutines.length && !sessionStatements.length) return null;
  const tokens = lex(text, lexOptions(card));
  const routine = listedCall(card, tokens, sideEffectRoutines);
  if (routine) return { kind: "routine", entry: routine };
  if (sessionStatements.length) {
    const entries = sessionStatements.map((e) => ({
      entry: e,
      words: e.trim().toUpperCase().split(/\s+/),
    }));
    for (const lead of leadingKeywords(tokens)) {
      for (const { entry, words } of entries)
        if (words.length <= lead.length && words.every((w, i) => lead[i] === w))
          return { kind: "statement", entry };
    }
  }
  return null;
}

/**
 * A name as the engine resolves it: cut to the card's identifiers.maxBytes bytes of UTF-8, at a character
 * boundary, on an engine that cuts a longer name silently. PostgreSQL resolves a 70-byte name to the table
 * named by its first 63 bytes, so a comparison with the uncut name would miss that table.
 */
export function cutName(card: DialectCard, name: string): string {
  const max = card.identifiers.maxBytes;
  if (!max || Buffer.byteLength(name) <= max) return name;
  let out = "";
  let bytes = 0;
  for (const ch of name) {
    bytes += Buffer.byteLength(ch);
    if (bytes > max) break;
    out += ch;
  }
  return out;
}

/** How the lexer reads a statement on this card's engine. */
export const lexOptions = (card: DialectCard) => ({
  quote: card.identifiers.quote,
  dollarQuotes: card.parameters.style === "numbered",
});

/** Whether a name as a statement writes it is the list entry, with both folded as the engine folds names (see guardRefusal). */
export function sameName(
  card: DialectCard,
  part: { text: string; quoted: boolean },
  entry: string,
): boolean {
  const fold = card.identifiers.unquotedFold;
  const foldEntry = (s: string) =>
    fold === "upper" ? s.toUpperCase() : fold === "lower" ? s.toLowerCase() : s;
  return part.quoted
    ? part.text === foldEntry(entry)
    : fold === "none"
      ? part.text.toLowerCase() === entry.toLowerCase()
      : foldEntry(part.text) === foldEntry(entry);
}

/** The first entry of a list of routines, written as guard.sideEffectRoutines is, that the statement's tokens call, or null. */
export function listedCall(
  card: DialectCard,
  tokens: Token[],
  list: string[],
): string | null {
  if (!list.length) return null;
  const entries = list.map((e) => ({ entry: e, parts: e.split(".") }));
  for (const call of routineCalls(tokens)) {
    for (const { entry, parts } of entries) {
      if (parts.length > call.parts.length) continue;
      const tail = call.parts.slice(call.parts.length - parts.length);
      if (parts.every((p, i) => sameName(card, tail[i]!, p))) return entry;
    }
  }
  return null;
}

/**
 * The first entry of a source's block list that the statement uses, or null. Statements match as the card's
 * guard.sessionStatements do. A routine matches by its own name, the last part of the entry, whatever schema
 * the entry or the call names, so that qsys2.qcmdexc also refuses CALL QCMDEXC and QSYS.QCMDEXC: a block list
 * refuses more rather than less. The target of a CALL counts as a call even without a parenthesis.
 */
export function blockRefusal(
  card: DialectCard,
  block: { statements: string[]; routines: string[] },
  text: string,
): Refusal | null {
  const statement = guardRefusal(
    {
      ...card,
      guard: { sideEffectRoutines: [], sessionStatements: block.statements },
    },
    text,
  );
  if (statement) return statement;
  if (!block.routines.length) return null;
  const tokens = lex(text, lexOptions(card));
  const names = routineCalls(tokens).map((c) => c.parts.at(-1)!);
  for (let k = 0; k + 1 < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind !== "word" || t.quoted || t.text.toUpperCase() !== "CALL")
      continue;
    let j = k + 1;
    while (
      tokens[j + 1]?.kind === "punct" &&
      (tokens[j + 1] as { text: string }).text === "." &&
      tokens[j + 2]?.kind === "word"
    )
      j += 2;
    const target = tokens[j];
    if (target?.kind === "word")
      names.push({ text: target.text, quoted: target.quoted });
  }
  for (const entry of block.routines) {
    const own = entry.split(".").at(-1)!;
    if (names.some((n) => sameName(card, n, own)))
      return { kind: "routine", entry };
  }
  return null;
}

/** The message of a refusal by a source's block list, as the envelope carries it. */
export function blockMessage(r: Refusal, source: string): string {
  return r.kind === "routine"
    ? `the routine ${r.entry} is on the block list of source ${source}, which refuses it in every mode`
    : `the statement ${r.entry} is on the block list of source ${source}, which refuses it in every mode`;
}

/** The message of a refusal, as the envelope carries it. */
export function refusalMessage(r: Refusal): string {
  return r.kind === "routine"
    ? `${r.entry} is on the source's list of routines with side effects, which observe mode refuses`
    : `${r.entry} is on the source's list of session statements, which observe mode refuses`;
}
