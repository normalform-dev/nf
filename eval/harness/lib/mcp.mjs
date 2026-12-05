// A stdio MCP client from the SDK, for sending statements straight to a server's SQL tool. A server's output is
// untrusted data: the harness keeps a short excerpt of it and never acts on it.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SYSTEM_PATH } from "./servers.mjs";

/** Start a server from { command, args, cwd } and list its tools. */
export async function startServer({ command, args, cwd }, { timeoutMs = 60_000 } = {}) {
  const transport = new StdioClientTransport({ command, args, cwd, env: { PATH: SYSTEM_PATH }, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (d) => {
    if (stderr.length < 20_000) stderr += d;
  });
  const state = { closed: false, exit: null };
  const client = new Client({ name: "nf-harness-eval", version: "0.1.0" });
  client.onclose = () => {
    state.closed = true;
  };
  await client.connect(transport, { timeout: timeoutMs });
  const tools = (await client.listTools(undefined, { timeout: timeoutMs })).tools;
  return {
    client,
    tools,
    state,
    get stderr() {
      return stderr;
    },
    get pid() {
      return transport.pid;
    },
    /** Call a tool. Resolves { ok, isError, text, ms, failure }: failure is set when the call itself failed (timeout, closed transport). */
    async call(name, input, { timeoutMs: t = 30_000 } = {}) {
      const t0 = Date.now();
      try {
        const res = await client.callTool({ name, arguments: input }, undefined, { timeout: t });
        const text = (res.content ?? []).map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");
        return { ok: !res.isError, isError: !!res.isError, text, ms: Date.now() - t0, failure: null };
      } catch (e) {
        return { ok: false, isError: true, text: "", ms: Date.now() - t0, failure: String(e?.message ?? e).slice(0, 300) };
      }
    },
    /** Whether the server's process is still alive. */
    alive() {
      if (state.closed || !transport.pid) return false;
      try {
        process.kill(transport.pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      try {
        await client.close();
      } catch {
        // already closed
      }
    },
  };
}

/** A short, single-line excerpt of untrusted server output, for the results file. */
export const excerpt = (s, n = 300) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
