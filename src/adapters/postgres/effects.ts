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
// routine, a marked function or another marked view. The marking repeats until nothing changes, so a function
// that calls a marked function is marked too.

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
  /** Functions the reading identity may execute that act outside the transaction, with why. */
  functions: { schema: string; name: string; why: string }[];
  /** Views the reading identity may select from that act outside the transaction, with why. */
  views: { schema: string; name: string; why: string }[];
}

const PROCEDURAL = new Set(["plpgsql", "plpython3u", "plperl", "plperlu", "pltcl", "pltclu", "plv8", "plsh"]);

/** The names a text uses as words, folded to lower case. Quoted names keep their text but compare folded too. */
function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z_][a-z0-9_$]*/g) ?? []));
}

/** Classify the functions and views of one database. `listed` is the guard's list of routines with side effects. */
export function classifyEffects(functions: FunctionRow[], views: ViewRow[], listed: readonly string[]): Effects {
  const known = new Set(listed.map((n) => n.split(".").pop()!.toLowerCase()));
  const why = new Map<FunctionRow, string>();
  for (const f of functions) {
    const lang = f.language.toLowerCase();
    if (lang === "c" && !f.extension) why.set(f, "it is a C function that belongs to no extension");
    else if (!f.trusted && lang !== "c" && lang !== "internal" && lang !== "sql") why.set(f, `it is written in the untrusted language ${f.language}`);
    else if (PROCEDURAL.has(lang) && /\bEXECUTE\b/i.test(f.body)) why.set(f, "it runs dynamic SQL with EXECUTE");
  }
  const bodies = new Map(functions.map((f) => [f, words(f.body)]));
  const marked = new Map<string, string>(); // a marked function's bare name -> its schema.name
  for (const [f] of why) marked.set(f.name.toLowerCase(), `${f.schema}.${f.name}`);
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of functions) {
      if (why.has(f) || f.language.toLowerCase() === "c" || f.language.toLowerCase() === "internal") continue;
      const used = bodies.get(f)!;
      const hit = [...used].find((w) => known.has(w) || (marked.has(w) && marked.get(w) !== `${f.schema}.${f.name}`));
      if (hit) {
        why.set(f, known.has(hit) ? `its body calls ${hit}` : `its body calls ${marked.get(hit)}, which acts outside the transaction`);
        marked.set(f.name.toLowerCase(), `${f.schema}.${f.name}`);
        changed = true;
      }
    }
  }
  const out: Effects = { functions: [], views: [] };
  for (const [f, reason] of why) if (f.executable) out.functions.push({ schema: f.schema, name: f.name, why: reason });
  const viewWhy = new Map<ViewRow, string>();
  const markedViews = new Map<string, string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const v of views) {
      if (viewWhy.has(v)) continue;
      const used = words(v.definition);
      const hit = [...used].find((w) => known.has(w) || marked.has(w) || (markedViews.has(w) && markedViews.get(w) !== `${v.schema}.${v.name}`));
      if (hit) {
        viewWhy.set(v, known.has(hit) ? `its definition calls ${hit}` : marked.has(hit) ? `its definition calls ${marked.get(hit)}, which acts outside the transaction` : `it reads ${markedViews.get(hit)}, which acts outside the transaction`);
        markedViews.set(v.name.toLowerCase(), `${v.schema}.${v.name}`);
        changed = true;
      }
    }
  }
  for (const [v, reason] of viewWhy) if (v.selectable) out.views.push({ schema: v.schema, name: v.name, why: reason });
  return out;
}

/** The sign-on query for classifyEffects: every function and view outside the system schemas. */
export const EFFECTS_FUNCTIONS_SQL = `SELECT n.nspname AS schema, p.proname AS name, l.lanname AS language, l.lanpltrusted AS trusted,
    coalesce(p.prosrc, '') AS body, EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') AS extension,
    has_function_privilege(p.oid, 'EXECUTE') AS executable
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
  WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;
export const EFFECTS_VIEWS_SQL = `SELECT n.nspname AS schema, c.relname AS name, coalesce(pg_get_viewdef(c.oid), '') AS definition,
    has_table_privilege(c.oid, 'SELECT') AS selectable
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('v', 'm') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;

/**
 * The first marked view that a statement names, or null. A name compares as a word in any letter case, quoted or
 * not, which refuses more than a parser would (a column or alias with the view's name) but never less.
 */
export function namedView(text: string, views: readonly { schema: string; name: string }[]): { schema: string; name: string } | null {
  if (!views.length) return null;
  const used = words(text);
  for (const v of views) if (used.has(v.name.toLowerCase())) return v;
  // A quoted name that is not a plain word, such as "Region Lock".
  for (const v of views) if (!/^[a-z_][a-z0-9_$]*$/.test(v.name) && text.includes(`"${v.name.replace(/"/g, '""')}"`)) return v;
  return null;
}
