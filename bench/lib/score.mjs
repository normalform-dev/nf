// Execution match: compare the rows of a model's answer with the rows of the gold SQL. Rows compare by
// position, column by column, and column names are ignored, as BIRD's own evaluator does. Two scores come
// out of each comparison:
//
//   correct      order matters when the gold SQL has an ORDER BY at its top level that fixes the order of
//                its rows, and then the rows must match one for one; otherwise the two results must hold
//                the same distinct rows.
//   correctSet   the two results hold the same distinct rows, whatever the order. This is BIRD's EX.
//
// Values are normalised first, so that the same answer reached through different arms compares equal: a
// number and its decimal text are one value, numbers agree to 10 significant digits, and a timestamp
// written with a space, a T, or an offset is one instant.

const NUMERIC = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(:\d{2}(\.\d+)?)?)\s*(Z|[+-]\d{2}(:?\d{2})?)?$/i;

function number(n) {
  if (!Number.isFinite(n)) return `n:${n}`;
  if (Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return `n:${n}`;
  return `n:${Number(n.toPrecision(10))}`;
}

/** One value in the form the comparison uses. */
export function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "bigint") return `n:${v}`;
  if (typeof v === "number") return number(v);
  if (v instanceof Date) return `t:${v.toISOString()}`;
  if (typeof v === "string") {
    const t = v.trim();
    if (NUMERIC.test(t)) {
      // An integer beyond 2^53 keeps its digits, which a double would round.
      if (/^[+-]?\d+$/.test(t) && t.replace(/^[+-]?0*/, "").length > 15) return `n:${BigInt(t)}`;
      return number(Number(t));
    }
    if (DATE.test(t)) return `d:${t}`;
    const m = TIMESTAMP.exec(t);
    if (m) {
      const offset = m[5] ? (m[5].toUpperCase() === "Z" ? "Z" : m[5].length === 3 ? `${m[5]}:00` : m[5].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")) : "Z";
      const ms = Date.parse(`${m[1]}T${m[2].length === 5 ? m[2] + ":00" : m[2]}${offset}`);
      if (!Number.isNaN(ms)) return `t:${new Date(ms).toISOString()}`;
    }
    return `s:${v}`;
  }
  return `j:${JSON.stringify(v)}`;
}

/** A row's key: its normalised values in column order. */
export const rowKey = (row) => JSON.stringify(row.map(normalizeValue));

/**
 * True when the statement has ORDER BY at its top level: not inside parentheses (a subquery, a CTE body or
 * a window's OVER clause), a string, a quoted name or a comment.
 */
export function hasTopLevelOrderBy(sql) {
  let depth = 0;
  const words = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
    } else if (c === "/" && sql[i + 1] === "*") {
      let nest = 1;
      i += 2;
      while (i < n && nest > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") (nest++, (i += 2));
        else if (sql[i] === "*" && sql[i + 1] === "/") (nest--, (i += 2));
        else i++;
      }
    } else if (c === "'" || c === '"' || c === "`") {
      const escapes = c === "'" && (sql[i - 1] === "E" || sql[i - 1] === "e");
      i++;
      while (i < n) {
        if (escapes && sql[i] === "\\") i += 2;
        else if (sql[i] === c && sql[i + 1] === c) i += 2;
        else if (sql[i] === c) break;
        else i++;
      }
      i++;
      words.length = 0;
      continue;
    } else if (c === "$" && /[A-Za-z_$]/.test(sql[i + 1] ?? "") && !/[\w$]/.test(sql[i - 1] ?? "")) {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        i = end < 0 ? n : end + m[0].length;
        continue;
      }
      i++;
    } else if (c === "(") {
      depth++;
      i++;
    } else if (c === ")") {
      depth--;
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < n && /[\w$]/.test(sql[j])) j++;
      const word = sql.slice(i, j).toUpperCase();
      if (depth === 0 && word === "BY" && words[words.length - 1] === "ORDER") return true;
      if (depth === 0) words.push(word);
      i = j;
      continue;
    } else {
      if (!/\s/.test(c) && depth === 0) words.push(c);
      i++;
    }
  }
  return false;
}

/**
 * Compare two results, each an array of rows and each row an array of values.
 * ordered: the rows must match one for one, in order. Otherwise the distinct rows must be the same.
 */
export function sameRows(predicted, gold, ordered) {
  const p = predicted.map(rowKey);
  const g = gold.map(rowKey);
  if (ordered) return p.length === g.length && p.every((k, i) => k === g[i]);
  const ps = new Set(p);
  const gs = new Set(g);
  return ps.size === gs.size && [...gs].every((k) => ps.has(k));
}

/**
 * Both scores of one answer. orderDetermined is false for a gold whose ORDER BY leaves ties, so that its own
 * order is only one of several correct ones; correct then compares the rows as sets.
 */
export function score(predicted, gold, goldSql, { orderDetermined = true } = {}) {
  const ordered = orderDetermined && hasTopLevelOrderBy(goldSql);
  return { correct: sameRows(predicted, gold, ordered), correctSet: sameRows(predicted, gold, false), ordered };
}
