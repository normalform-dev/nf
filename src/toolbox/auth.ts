// Verifying the tokens of a run's identity, as Toolbox does for its native authorization. A generic service's
// keys come from the jwks_uri that its authorizationServer's OpenID discovery document names; a google service's
// keys are Google's. Both check the signature, the audience and the expiry with the jose package. The claims stay
// on the host: nothing here reaches the sandbox.
import { createRemoteJWKSet, type JWTPayload, jwtVerify } from "jose";
import { StopError } from "../runtime/errors.js";
import type { AuthService } from "./load.js";

const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
/** How long a key set or a discovery document may take to arrive. */
const FETCH_TIMEOUT_MS = 5000;

/** Key sets by URL, so that a process that runs many times, such as the MCP server, fetches each one once. */
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const keySet = (url: string) => {
  let ks = keySets.get(url);
  if (!ks) {
    ks = createRemoteJWKSet(new URL(url), {
      timeoutDuration: FETCH_TIMEOUT_MS,
    });
    keySets.set(url, ks);
  }
  return ks;
};

const refuse = (service: string, why: string, next?: string): never => {
  throw new StopError(
    "AUTH_REQUIRED",
    `the token for ${service} was refused: ${why}`,
    next,
  );
};

/** The advice when the auth service's keys cannot be read: the token may be fine, and the provider is what failed. */
const unreachable = (service: string) =>
  `Stop and tell the person what the message says: nf could not read the keys of the auth service ${service}, so the token could not be checked. Its authorizationServer in the Toolbox file, or the network to it, needs fixing, not the token.`;

async function discover(service: AuthService): Promise<string> {
  const base = service.authorizationServer!.replace(/\/+$/, "");
  let doc: unknown;
  try {
    const res = await fetch(`${base}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    doc = await res.json();
  } catch (e) {
    return refuse(
      service.name,
      `the discovery document of ${base} cannot be read (${(e as Error).message})`,
      unreachable(service.name),
    );
  }
  const uri = (doc as { jwks_uri?: unknown } | null)?.jwks_uri;
  if (typeof uri !== "string" || !/^https?:\/\//.test(uri))
    return refuse(
      service.name,
      `the discovery document of ${base} names no jwks_uri`,
      unreachable(service.name),
    );
  return uri;
}

/**
 * Verify one token against its auth service and return its claims. A token that fails any check is refused with
 * AUTH_REQUIRED, and the message says which check failed without repeating the token.
 */
export async function verifyToken(
  service: AuthService,
  token: string,
): Promise<JWTPayload> {
  token = token.trim();
  if (!token) return refuse(service.name, "it is empty");
  const jwks =
    service.type === "google"
      ? keySet(GOOGLE_JWKS)
      : keySet(await discover(service));
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, jwks, {
      audience:
        service.type === "google" ? service.clientId! : service.audience!,
      ...(service.type === "google" ? { issuer: GOOGLE_ISSUERS } : {}),
      // A token without an expiry would never expire.
      requiredClaims: ["exp"],
    }));
  } catch (e) {
    const code = (e as { code?: string }).code;
    const keysUnread =
      code === "ERR_JWKS_TIMEOUT" || code === "ERR_JOSE_GENERIC";
    const why =
      code === "ERR_JWT_EXPIRED"
        ? "it has expired"
        : code === "ERR_JWT_CLAIM_VALIDATION_FAILED"
          ? `${(e as Error).message}`
          : code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ||
              code === "ERR_JWKS_NO_MATCHING_KEY"
            ? "its signature does not match the service's keys"
            : keysUnread
              ? `the service's keys cannot be read (${(e as Error).message})`
              : `it is not a valid token (${(e as Error).message})`;
    return refuse(
      service.name,
      why,
      keysUnread ? unreachable(service.name) : undefined,
    );
  }
  // A generic service may require scopes, which the token's scope claim lists separated by spaces.
  if (service.scopesRequired?.length) {
    const held = new Set(
      typeof payload.scope === "string"
        ? payload.scope.split(/\s+/)
        : Array.isArray(payload.scope)
          ? payload.scope.map(String)
          : [],
    );
    const missing = service.scopesRequired.filter((s) => !held.has(s));
    if (missing.length)
      refuse(service.name, `it lacks the scopes ${missing.join(", ")}`);
  }
  return payload;
}
