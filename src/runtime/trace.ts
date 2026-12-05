// Trace tags, after MCP Toolbox's --sql-commenter: a comment in the sqlcommenter format that names the run and the
// call, added to a statement on its way to the engine, so that a database administrator can tie a statement in the
// server's own views and logs to the run and the evidence entry that sent it. The bridge adds it after the guard has
// read the statement, and the evidence and the journal keep the statement without it.
import { endsOpen, type LexOptions } from "./lexer.js";

/**
 * A value as sqlcommenter writes it: URL-encoded, then in single quotes. encodeURIComponent leaves ' and * as they
 * are, so both are encoded too: a value can then close neither its quotes nor the comment.
 */
const encode = (v: string) =>
  encodeURIComponent(v).replace(/'/g, "%27").replace(/\*/g, "%2A");

/** The comment for one call: /*nf_run='<id>',nf_ref='<ref>'*\/, keys in the order the phase 4 design note gives. */
export function traceComment(runId: string, ref: string): string {
  return `/*${encode("nf_run")}='${encode(runId)}',${encode("nf_ref")}='${encode(ref)}'*/`;
}

/**
 * The statement with its trace comment. The comment goes on a line of its own, so that a trailing -- comment cannot
 * swallow it, and before a trailing semicolon when the statement ends with one, as sqlcommenter places it. A
 * statement that ends inside a string, a quoted name or a block comment it never closes is sent without the comment:
 * the engine would read the comment as part of that text, and would then report an error about text the script
 * never wrote. `options` say how the source's engine quotes, as the guard reads them from its card.
 */
export function withTraceTag(
  text: string,
  runId: string,
  ref: string,
  options: LexOptions,
): string {
  if (endsOpen(text, options)) return text;
  const body = text.trimEnd();
  const comment = traceComment(runId, ref);
  return body.endsWith(";")
    ? `${body.slice(0, -1)}\n${comment};`
    : `${body}\n${comment}`;
}

/**
 * An engine's error on the tagged form of `text`, as the engine would have reported it on `text` itself, so that the
 * evidence and the journal are the same with tags on and off. The trace comment is taken out of the message, which
 * may quote the text near the error, and a position past the comment, such as the end of the input or a trailing
 * semicolon, moves back by the comment's length. Any other position is left as it is: an engine's lexer skips a
 * comment, so it reports no place inside one, and an adapter that sends a prefix of its own, such as EXPLAIN, moves
 * the places before the comment by the same amount with tags on and off. Positions count code points, as the
 * adapter contract says; the comment is ASCII, so its length is the same in either count.
 */
export function untagError<E extends { message: string; position?: number }>(
  err: E,
  text: string,
  runId: string,
  ref: string,
): E {
  const comment = traceComment(runId, ref);
  const body = text.trimEnd();
  const at = [...(body.endsWith(";") ? body.slice(0, -1) : body)].length;
  const length = comment.length + 1;
  const message = err.message
    .split(`\n${comment}`)
    .join("")
    .split(comment)
    .join("");
  const p = err.position;
  return p !== undefined && p > at + length
    ? { ...err, message, position: p - length }
    : { ...err, message };
}
