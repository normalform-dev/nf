// Starting nf mcp on stdio. The identity in NF_AUTH_<SERVICE> is verified once here, before the server answers
// anything, so that a bad token stops the server at start instead of failing every call. stdout carries only the
// protocol; everything for a person goes to stderr.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { identityFromEnv, verifyToken } from "../toolbox/index.js";
import { createMcpServer, type McpOptions } from "./server.js";

export {
  createMcpServer,
  FIXED_TOOLS,
  type McpOptions,
  SEARCH_LIMIT,
} from "./server.js";

/**
 * Verify the identity in the environment against the toolbox's auth services. A token that fails throws
 * AUTH_REQUIRED, and the message names the service and the check without repeating the token.
 */
export async function identityAtStart(
  o: Pick<McpOptions, "toolbox">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  if (!o.toolbox) return {};
  const identity = identityFromEnv(o.toolbox, env);
  for (const [service, token] of Object.entries(identity))
    await verifyToken(o.toolbox.authServices[service]!, token);
  return identity;
}

/** Serve on stdin and stdout until stdin ends and every request received has its answer. Resolves when the server has closed. */
export async function serveStdio(
  o: Omit<McpOptions, "identity">,
): Promise<void> {
  const identity = await identityAtStart(o);
  const services = Object.keys(identity);
  if (services.length)
    o.progress?.(`nf mcp: verified the tokens of ${services.join(", ")}`);
  const server = await createMcpServer({ ...o, identity });
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
  });
  await server.connect(transport);
  // Requests received and not yet answered. A client may close stdin right after its last request, as a pipe of
  // requests does, so the server answers every request it received before it closes; each run's own time budget
  // bounds how long that takes.
  let pending = 0;
  let drained: (() => void) | undefined;
  const receive = transport.onmessage!;
  transport.onmessage = (m) => {
    if ("id" in m && "method" in m) pending++;
    receive(m);
  };
  const send = transport.send.bind(transport);
  transport.send = async (m) => {
    try {
      await send(m);
    } finally {
      if ("id" in m && !("method" in m) && --pending === 0) drained?.();
    }
  };
  // The transport does not close when its client closes stdin, so the server closes itself then.
  process.stdin.once("end", () => {
    const answered = pending
      ? new Promise<void>((resolve) => {
          drained = resolve;
        })
      : Promise.resolve();
    void answered.then(() => server.close());
  });
  o.progress?.(`nf mcp: serving ${Object.keys(o.sources).join(", ")} on stdio`);
  await closed;
  // The last responses may still sit in stdout's buffer, which process.exit would drop on a pipe.
  await new Promise<void>((resolve) =>
    process.stdout.write("", () => resolve()),
  );
}
