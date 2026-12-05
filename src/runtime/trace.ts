// Trace tags, after MCP Toolbox's --sql-commenter: a comment in the sqlcommenter format that names the run and the
// call, added to a statement on its way to the engine, so that a database administrator can tie a statement in the
// server's own views and logs to the run and the evidence entry that sent it. The bridge adds it after the guard has
// read the statement, and the evidence and the journal keep the statement without it.

/**
 * A value as sqlcommenter writes it: URL-encoded, then in single quotes. encodeURIComponent leaves ' and * as they
 * are, so both are encoded too: a value can then close neither its quotes nor the comment.
 */
const encode = (v: string) => encodeURIComponent(v).replace(/'/g, "%27").replace(/\*/g, "%2A");

/** The comment for one call: /*nf_run='<id>',nf_ref='<ref>'*\/, keys in the order the phase 4 design note gives. */
export function traceComment(runId: string, ref: string): string {
  return `/*${encode("nf_run")}='${encode(runId)}',${encode("nf_ref")}='${encode(ref)}'*/`;
}

/**
 * The statement with its trace comment. The comment goes on a line of its own, so that a trailing -- comment cannot
 * swallow it, and before a trailing semicolon when the statement ends with one, as sqlcommenter places it.
 */
export function withTraceTag(text: string, runId: string, ref: string): string {
  const body = text.trimEnd();
  const comment = traceComment(runId, ref);
  return body.endsWith(";") ? `${body.slice(0, -1)}\n${comment};` : `${body}\n${comment}`;
}
