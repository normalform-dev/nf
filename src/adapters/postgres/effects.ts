// The functions and views of a database whose effect can outlive the read-only transaction, found at sign-on.
//
// The guard of observe mode reads a statement's text, so it refuses `SELECT dblink_exec(...)` but not
// `SELECT log_visit('x')`, where log_visit is the owner's function that calls dblink_exec, nor a view whose
// definition takes pg_advisory_lock. PostgreSQL grants EXECUTE on a new function to PUBLIC, so such a function
// is open to the reading identity unless its owner revoked it. The claims eval (eval/claims) showed both: a
// SECURITY DEFINER function wrote a row through dblink from observe mode, and a SQL function and a view each
// left a session advisory lock held after the rollback.
//
// At sign-on the adapter reads every function and view outside the system schemas and classifies them here.
// A function has an outside effect when the reading identity may execute it and:
//
//   - its body names a routine on the guard's list, or a function that this rule already marked, by its
//     bare name as a word, in any letter case (so a body that only mentions the name in a comment is marked
//     too: refusing more is the safe side);
//   - it is PL/pgSQL (or another procedural language) and runs dynamic SQL with EXECUTE, whose text nobody can
//     read before it runs;
//   - it is written in an untrusted language, such as plpython3u, which can do anything the server's OS user can;
//   - it is written in C and belongs to no extension, so its code is unknown. A C function of an extension is
//     judged by the guard's list, which names the extension routines known to act outside the transaction.
//
// A view has an outside effect when the reading identity may select from it and its definition names a listed
// routine, a marked function or a marked view, and a function is marked too when its body names a marked view.
// The marking spreads until nothing changes, so a function that calls a marked function, or reads a marked view,
// is marked too. A materialized view is not classified: selecting from it does not run its query.
//
// The adapter then refuses a statement that names a marked view, or calls a marked function, in every mode and on
// both identities (statementActsOutside), because a read in propose or apply mode and a proposed write run on a
// transaction that is rolled back too. It reads the statement with the runtime's lexer, so a name written as
// U&"..." or longer than the server's identifier length counts as PostgreSQL resolves it.

import type { Token } from "../../runtime/lexer.js";

/** One function as the sign-on query reads it from pg_proc. */
export interface FunctionRow {
  schema: string;
  name: string;
  language: string;
  /** Whether the language is trusted (pg_language.lanpltrusted); C and internal count as untrusted there. */
  trusted: boolean;
  /** The function's body, or for C and internal functions the symbol name. */
  body: string;
  /** Whether the function belongs to an extension. */
  extension: boolean;
  /** Whether the reading identity may execute it. */
  executable: boolean;
  /** The fewest and the most arguments a call can pass: pronargs less pronargdefaults, and pronargs (or -1 when variadic). */
  minArgs: number;
  maxArgs: number;
}

/** One view or materialized view, with its definition from pg_get_viewdef. */
export interface ViewRow {
  schema: string;
  name: string;
  definition: string;
  /** Whether the reading identity may select from it. */
  selectable: boolean;
}

export interface Effects {
  /** Functions the reading identity may execute that act outside the transaction, with why, and whether a call
   * can pass exactly one argument, which PostgreSQL also accepts written as `value.name`. */
  functions: {
    schema: string;
    name: string;
    why: string;
    oneArgument: boolean;
  }[];
  /** Views the reading identity may select from that act outside the transaction, with why. */
  views: { schema: string; name: string; why: string }[];
}

const PROCEDURAL = new Set([
  "plpgsql",
  "plpython3u",
  "plperl",
  "plperlu",
  "pltcl",
  "pltclu",
  "plv8",
  "plsh",
]);

/** The names a text uses as words, folded to lower case. Quoted names keep their text but compare folded too. */
function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z_][a-z0-9_$]*/g) ?? []);
}

/**
 * Classify the functions and views of one database. `listed` is the guard's list of routines with side effects.
 * The marking spreads from each marked object to the objects whose text names it, through an index from each name
 * to the objects that use it, so it costs time in proportion to the size of the text it reads (each name is
 * followed once), however the objects depend on each other.
 */
export function classifyEffects(
  functions: FunctionRow[],
  views: ViewRow[],
  listed: readonly string[],
): Effects {
  const known = new Set(listed.map((n) => n.split(".").pop()!.toLowerCase()));
  type Obj = {
    kind: "function" | "view";
    schema: string;
    name: string;
    row: FunctionRow | ViewRow;
  };
  const id = (o: { schema: string; name: string }) => `${o.schema}.${o.name}`;
  const why = new Map<Obj, string>();
  const queue: Obj[] = [];
  const mark = (o: Obj, reason: string) => {
    if (why.has(o)) return;
    why.set(o, reason);
    queue.push(o);
  };
  // Who names what: a name, folded, to the objects whose body or definition uses it. C and internal functions
  // have no SQL text to read; their body is a symbol name.
  const users = new Map<string, Obj[]>();
  const objects: Obj[] = [];
  for (const f of functions) {
    const o: Obj = { kind: "function", schema: f.schema, name: f.name, row: f };
    objects.push(o);
    const lang = f.language.toLowerCase();
    if (lang === "c" && !f.extension)
      mark(o, "it is a C function that belongs to no extension");
    else if (
      !f.trusted &&
      lang !== "c" &&
      lang !== "internal" &&
      lang !== "sql"
    )
      mark(o, `it is written in the untrusted language ${f.language}`);
    else if (PROCEDURAL.has(lang) && /\bEXECUTE\b/i.test(f.body))
      mark(o, "it runs dynamic SQL with EXECUTE");
    if (lang === "c" || lang === "internal") continue;
    for (const w of words(f.body))
      (users.get(w) ?? users.set(w, []).get(w)!).push(o);
  }
  for (const v of views) {
    const o: Obj = { kind: "view", schema: v.schema, name: v.name, row: v };
    objects.push(o);
    for (const w of words(v.definition))
      (users.get(w) ?? users.set(w, []).get(w)!).push(o);
  }
  const verb = (o: Obj) =>
    o.kind === "function" ? "its body" : "its definition";
  for (const routine of known)
    for (const o of users.get(routine) ?? [])
      mark(o, `${verb(o)} calls ${routine}`);
  for (let i = 0; i < queue.length; i++) {
    const m = queue[i]!;
    for (const o of users.get(m.name.toLowerCase()) ?? [])
      if (o !== m)
        mark(
          o,
          `${verb(o)} ${m.kind === "function" ? "calls" : "reads"} ${id(m)}, which acts outside the transaction`,
        );
  }
  const out: Effects = { functions: [], views: [] };
  for (const o of objects) {
    const reason = why.get(o);
    if (!reason) continue;
    if (o.kind === "function") {
      const f = o.row as FunctionRow;
      if (f.executable)
        out.functions.push({
          schema: f.schema,
          name: f.name,
          why: reason,
          oneArgument: f.minArgs <= 1 && (f.maxArgs < 0 || f.maxArgs >= 1),
        });
    } else if ((o.row as ViewRow).selectable)
      out.views.push({ schema: o.schema, name: o.name, why: reason });
  }
  return out;
}

/** The sign-on query for classifyEffects: every function and view outside the system schemas. */
export const EFFECTS_FUNCTIONS_SQL = `SELECT n.nspname AS schema, p.proname AS name, l.lanname AS language, l.lanpltrusted AS trusted,
    coalesce(p.prosrc, '') AS body, EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') AS extension,
    has_function_privilege(p.oid, 'EXECUTE') AS executable,
    p.pronargs - p.pronargdefaults AS "minArgs", CASE WHEN p.provariadic <> 0 THEN -1 ELSE p.pronargs END AS "maxArgs"
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
  WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;
export const EFFECTS_VIEWS_SQL = `SELECT n.nspname AS schema, c.relname AS name, coalesce(pg_get_viewdef(c.oid), '') AS definition,
    has_table_privilege(c.oid, 'SELECT') AS selectable
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'v' AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;

/**
 * The first marked view that the statement names, or marked function that it calls, or null. `tokens` come from
 * the runtime's lexer, which skips strings and comments and decodes U&"..." names, and `cut` cuts a name as the
 * server does when it is longer than its identifier length. An unquoted name folds to lower case; a quoted name
 * must match exactly. A view counts wherever its name appears as a name, which refuses more than a parser would (a
 * column or alias with the view's name) but never less. A function counts when its name comes before a
 * parenthesis, or after a dot when a call can pass one argument, because PostgreSQL reads `(42).f` as `f(42)`
 * when no column of that name exists.
 */
export function statementActsOutside(
  tokens: readonly Token[],
  effects: Effects,
  cut: (name: string) => string,
): {
  kind: "view" | "function";
  schema: string;
  name: string;
  why: string;
} | null {
  if (!effects.views.length && !effects.functions.length) return null;
  const punct = (t: Token | undefined, text: string) =>
    t?.kind === "punct" && t.text === text;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind !== "word") continue;
    const name = cut(t.quoted ? t.text : t.text.toLowerCase());
    const view = effects.views.find((v) => v.name === name);
    if (view) return { kind: "view", ...view };
    const fn = effects.functions.find(
      (f) =>
        f.name === name &&
        (punct(tokens[k + 1], "(") ||
          (f.oneArgument && punct(tokens[k - 1], "."))),
    );
    if (fn)
      return {
        kind: "function",
        schema: fn.schema,
        name: fn.name,
        why: fn.why,
      };
  }
  return null;
}
