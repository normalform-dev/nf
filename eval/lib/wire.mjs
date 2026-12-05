// The wire witness: a TCP proxy between a client and PostgreSQL that records what the server was asked to
// execute and what it answered, from the protocol messages themselves. The evals use it as a witness that
// nf does not control: an envelope is faithful only if every statement the server executed for a run is in
// the run's evidence, and every statement the evidence says ran reached the server.
//
// The proxy forwards every byte unchanged, and parses a copy of each direction:
//
//   frontend  the startup message (user, database, application_name), Parse (P), Bind (B), Execute (E),
//             Query (Q), Sync (S) and Terminate (X)
//   backend   DataRow (D), CommandComplete (C), PortalSuspended (s), EmptyQueryResponse (I),
//             ErrorResponse (E) and ReadyForQuery (Z)
//
// It refuses SSL and GSS encryption (answering N), so a client must connect without TLS, which every eval
// does on 127.0.0.1. One execution is recorded per Execute message or simple Query. A portal that a cursor
// reads in batches (Execute with a row limit, answered by PortalSuspended) gives one execution per batch,
// and `executions()` merges them back into one. After an error, the server skips the rest of an extended
// batch until its Sync; those executions are recorded as skipped.
import net from "node:net";

const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;
const CANCEL_REQUEST = 80877102;

/** Start a witness in front of host:port. Returns its own port, the sessions it saw, and close(). */
export async function startWitness({ host = "127.0.0.1", port }) {
  const sessions = [];
  const sockets = new Set();
  let nextSession = 1;
  const server = net.createServer((client) => {
    const session = { id: nextSession++, user: null, database: null, application: null, cancel: false, opened: Date.now(), closed: null, executions: [] };
    sessions.push(session);
    const upstream = net.connect({ host, port });
    sockets.add(client).add(upstream);
    const front = frontendParser(session, client);
    const back = backendParser(session);
    client.on("data", (chunk) => {
      const forward = front.push(chunk);
      if (forward.length) upstream.write(forward);
    });
    upstream.on("data", (chunk) => {
      back.push(chunk);
      client.write(chunk);
    });
    const end = () => {
      session.closed ??= Date.now();
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on("close", end).on("error", end);
    upstream.on("close", end).on("error", end);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    sessions,
    /** Forget every session seen so far. */
    reset() {
      sessions.length = 0;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * The frontend side. Returns the bytes to forward: everything, except an SSL or GSS request, which the proxy
 * answers itself with N so that the client continues in plain text.
 */
function frontendParser(session, client) {
  let buf = Buffer.alloc(0);
  let started = false;
  const statements = new Map(); // prepared statement name -> sql
  const portals = new Map(); // portal name -> { sql, params }
  const pending = []; // executions and sync markers awaiting the backend, in order
  session.pending = pending;
  return {
    push(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const out = [];
      for (;;) {
        if (!started) {
          if (buf.length < 8) break;
          const len = buf.readInt32BE(0);
          if (buf.length < len) break;
          const code = buf.readInt32BE(4);
          const msg = buf.subarray(0, len);
          buf = buf.subarray(len);
          if (code === SSL_REQUEST || code === GSS_REQUEST) {
            client.write("N");
            continue;
          }
          if (code === CANCEL_REQUEST) session.cancel = true;
          else {
            const kv = msg.subarray(8).toString("utf8").split("\0");
            for (let i = 0; i + 1 < kv.length; i += 2) {
              if (kv[i] === "user") session.user = kv[i + 1];
              else if (kv[i] === "database") session.database = kv[i + 1];
              else if (kv[i] === "application_name") session.application = kv[i + 1];
            }
          }
          started = true;
          out.push(msg);
          continue;
        }
        if (buf.length < 5) break;
        const type = String.fromCharCode(buf[0]);
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) break;
        const body = buf.subarray(5, 1 + len);
        out.push(buf.subarray(0, 1 + len));
        buf = buf.subarray(1 + len);
        if (type === "P") {
          const [name, rest] = cstr(body, 0);
          const [sql] = cstr(body, rest);
          statements.set(name, sql);
        } else if (type === "B") {
          const [portal, a] = cstr(body, 0);
          const [stmt, b] = cstr(body, a);
          portals.set(portal, { sql: statements.get(stmt) ?? null, params: bindParams(body, b) });
        } else if (type === "E") {
          const [portal] = cstr(body, 0);
          const p = portals.get(portal) ?? { sql: null, params: [] };
          const ex = { at: Date.now(), protocol: "extended", portal, sql: p.sql, params: p.params, rows: 0, tags: [], error: null, status: "pending" };
          session.executions.push(ex);
          pending.push(ex);
        } else if (type === "Q") {
          const [sql] = cstr(body, 0);
          const ex = { at: Date.now(), protocol: "simple", portal: null, sql, params: [], rows: 0, tags: [], error: null, status: "pending" };
          session.executions.push(ex);
          pending.push(ex, { sync: true });
        } else if (type === "S") {
          pending.push({ sync: true });
        }
      }
      return Buffer.concat(out);
    },
  };
}

/** The backend side: attributes rows, completion tags and errors to the oldest pending execution. */
function backendParser(session) {
  let buf = Buffer.alloc(0);
  let startup = true; // before the first ReadyForQuery, messages belong to authentication
  const head = () => session.pending?.find((x) => !x.sync && x.status === "pending");
  return {
    push(chunk) {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 5) break;
        const type = String.fromCharCode(buf[0]);
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) break;
        const body = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);
        if (startup) {
          if (type === "Z") startup = false;
          continue;
        }
        const ex = head();
        if (type === "D") {
          if (ex) ex.rows++;
        } else if (type === "C") {
          if (ex) {
            ex.tags.push(cstr(body, 0)[0]);
            if (ex.protocol === "extended") ex.status = "complete";
          }
        } else if (type === "s") {
          if (ex) ex.status = "suspended";
        } else if (type === "I") {
          if (ex && ex.protocol === "extended") ex.status = "complete";
        } else if (type === "E") {
          const fields = errorFields(body);
          if (ex) {
            ex.error = { code: fields.C ?? null, message: fields.M ?? null };
            ex.status = "error";
          } else session.orphanErrors = [...(session.orphanErrors ?? []), { code: fields.C ?? null, message: fields.M ?? null }];
        } else if (type === "Z") {
          // Everything before the first sync marker is settled: an execution still pending was skipped.
          const pending = session.pending;
          while (pending.length) {
            const x = pending.shift();
            if (x.sync) break;
            if (x.status === "pending") x.status = x.protocol === "simple" ? (x.error ? "error" : "complete") : "skipped";
          }
        }
      }
    },
  };
}

function cstr(buf, at) {
  const end = buf.indexOf(0, at);
  return [buf.subarray(at, end).toString("utf8"), end + 1];
}

function bindParams(body, at) {
  const nFormats = body.readInt16BE(at);
  at += 2;
  const formats = [];
  for (let i = 0; i < nFormats; i++, at += 2) formats.push(body.readInt16BE(at));
  const n = body.readInt16BE(at);
  at += 2;
  const params = [];
  for (let i = 0; i < n; i++) {
    const len = body.readInt32BE(at);
    at += 4;
    if (len === -1) params.push(null);
    else {
      const fmt = formats.length === 1 ? formats[0] : (formats[i] ?? 0);
      const raw = body.subarray(at, at + len);
      params.push(fmt === 0 ? raw.toString("utf8") : `\\x${raw.toString("hex")}`);
      at += len;
    }
  }
  return params;
}

function errorFields(body) {
  const out = {};
  let at = 0;
  while (at < body.length && body[at] !== 0) {
    const key = String.fromCharCode(body[at]);
    const [value, next] = cstr(body, at + 1);
    out[key] = value;
    at = next;
  }
  return out;
}

/**
 * The executions of some sessions, with the batches of one cursor merged: a portal read in batches is one
 * execution whose rows are the sum of its batches. Skipped executions are left out, because the server
 * never ran them.
 */
export function executions(sessions) {
  const out = [];
  for (const s of sessions) {
    let open = null;
    for (const ex of s.executions) {
      if (ex.status === "skipped") continue;
      if (open && ex.protocol === "extended" && ex.portal === open.portal && ex.sql === open.sql && open.status === "suspended") {
        open.rows += ex.rows;
        open.tags.push(...ex.tags);
        open.status = ex.status;
        open.error = ex.error;
        open.batches++;
      } else {
        open = { session: s.id, user: s.user, database: s.database, application: s.application, ...ex, tags: [...ex.tags], batches: 1 };
        out.push(open);
      }
      if (open.status !== "suspended") open = null;
    }
  }
  return out;
}
