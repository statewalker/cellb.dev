/**
 * Cloudflare Access: `ctx.access`, as a Worker behind it has on Cloudflare.
 *
 * On Cloudflare, Access signs a visitor in before the Worker runs, and the Worker reads who it is
 * from `ctx.access` (`aud`, `getIdentity()`). `workerd serve` has no setting for it: what fills it
 * there is Cloudflare's edge, and `wrangler dev` from the configuration's `access.dev`. Here the
 * host says which (`AccessOptions`), never the project's configuration, as for `network`:
 *
 * - a host that real Access stands in front of (Cloudflare Tunnel, a proxied DNS record) names its
 *   team and its application. Every request then needs the JWT Access adds to it
 *   (`Cf-Access-Jwt-Assertion`), checked here: whoever finds the host's own address and goes
 *   around Access has none;
 * - `"dev"` gives every request the identity `access.dev` invents, as `wrangler dev` does.
 *
 * Without the option a Worker has no `ctx.access`, and reads Access's header unchecked.
 */

/** Access in front of a host: which team signs the JWTs, and for which application. */
export interface AccessTeam {
  /**
   * The Zero Trust team: its name (`acme`), its domain (`acme.cloudflareaccess.com`) or its URL.
   * Plain `http:` is taken for a loopback address only (a stand-in for tests).
   */
  team: string;
  /** The application's audience tag (AUD), or those of all the applications in front of the host. */
  aud: string | string[];
  /**
   * Whether a request without Access's JWT is refused (403), the default. `false` for a host some
   * of whose paths have an Access "Bypass" policy: those requests come without one, and have no
   * `ctx.access`. A JWT that does not hold is refused either way.
   */
  required?: boolean;
}

/** Who a Worker's visitors are: what Cloudflare Access says, or `access.dev`'s invented one. */
export type AccessOptions = AccessTeam | "dev";

/** wrangler.json's `access`: only `dev`, the identity `wrangler dev` invents. */
export interface AccessConfig {
  dev?: { aud: string; identity?: Record<string, unknown> };
}

/** What `getIdentity()` gives: Access's own fields, and the identity provider's. */
export type AccessIdentity = Record<string, unknown>;

const readIdentity = new WeakMap<object, () => Promise<AccessIdentity | undefined>>();

/** `ctx.access`. */
export class AccessContext {
  /** The audience tag of the Access application the visitor signed in to. */
  declare readonly aud: string;
  constructor(aud: string, identity: () => Promise<AccessIdentity | undefined>) {
    Object.defineProperty(this, "aud", { value: aud, enumerable: true });
    readIdentity.set(this, identity);
  }
  /** Who the visitor is, as Access knows them; undefined when Access does not say. */
  async getIdentity(): Promise<AccessIdentity | undefined> {
    const read = readIdentity.get(this);
    if (!read) throw new TypeError("Illegal invocation");
    return read();
  }
  get [Symbol.toStringTag]() {
    return "AccessContext";
  }
}

// On the request, from the host's check to the handler's `ctx`. Worker code holds the request but
// not this map, so nothing it makes carries an identity (as on Cloudflare, where a subrequest and
// a service binding's call have none).
const accessOfRequest = new WeakMap<Request, AccessContext>();

/** The `ctx.access` of a request the host checked. */
export const accessOf = (req: Request): AccessContext | undefined => accessOfRequest.get(req);

/** The header Access adds to each request it lets through. */
export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";

/** A JWT that is not Access's word on this request. */
class Refused extends Error {}
/** The team's keys could not be read: nothing can be checked. */
class NoKeys extends Error {}

/** How long the team's keys are used before they are read again, and how long after one reading
 * the next may come. Access rotates them every 6 weeks and takes the old one for 7 days more. */
const KEYS_MS = 60 * 60_000;
const RETRY_MS = 30_000;
/** How long the team's servers may take to answer. */
const TEAM_TIMEOUT_MS = 10_000;
/** How far this host's clock may be behind Access's. */
const SKEW_S = 60;

/** The team's URL, without a trailing slash: the `iss` of its JWTs. */
export function accessIssuer(team: string): string {
  const named = /^[a-z0-9-]+$/i.test(team) ? `${team}.cloudflareaccess.com` : team;
  let url: URL | undefined;
  try {
    url = new URL(named.includes("://") ? named : `https://${named}`);
  } catch {}
  const local = url && /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);
  if (!url || (url.protocol !== "https:" && !(local && url.protocol === "http:")))
    throw new TypeError(`access.team: ${JSON.stringify(team)} is not an Access team`);
  return url.origin;
}

const bytesOf = (base64url: string) =>
  Uint8Array.from(atob(base64url.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );

const jsonOf = (base64url: string): Record<string, unknown> => {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytesOf(base64url)));
    if (value && typeof value === "object") return value;
  } catch {}
  throw new Refused("not a JWT");
};

export interface AccessVerifier {
  /** The `ctx.access` of a request with this JWT; throws when it is not Access's word. */
  check(jwt: string): Promise<AccessContext>;
}

/** Checks the JWTs of one team, for the applications `aud`. `fetch`: the host's own. */
export function accessVerifier(
  options: AccessTeam,
  fetch: typeof globalThis.fetch,
  now: () => number = Date.now,
): AccessVerifier {
  const iss = accessIssuer(options.team);
  const auds = [options.aud].flat();
  if (!auds.length || !auds.every((a) => typeof a === "string" && a))
    throw new TypeError("access.aud: the Access application's audience tag");
  const ask = (path: string, headers?: Record<string, string>) =>
    fetch(`${iss}/cdn-cgi/access/${path}`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(TEAM_TIMEOUT_MS),
    });

  let keys = new Map<string, CryptoKey>();
  let read = Number.NEGATIVE_INFINITY;
  let tried = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | undefined;
  const readKeys = async () => {
    tried = now();
    const res = await ask("certs");
    if (!res.ok) throw new Error(`${iss}/cdn-cgi/access/certs answered ${res.status}`);
    const { keys: jwks } = (await res.json()) as { keys: (JsonWebKey & { kid?: string })[] };
    const made = new Map<string, CryptoKey>();
    for (const jwk of jwks)
      if (jwk.kid && jwk.kty === "RSA")
        made.set(
          jwk.kid,
          await crypto.subtle.importKey(
            "jwk",
            { kty: jwk.kty, n: jwk.n, e: jwk.e },
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["verify"],
          ),
        );
    keys = made;
    read = now();
  };
  const keyOf = async (kid: string): Promise<CryptoKey> => {
    // An unknown key may be a new one: asked for, but not by each request that invents one.
    const wanted = !keys.has(kid) || now() - read >= KEYS_MS;
    if (!keys.size || (wanted && (reading || now() - tried >= RETRY_MS))) {
      reading ??= readKeys().finally(() => {
        reading = undefined;
      });
      await reading.catch((e) => {
        // a key known from before still holds while the team's servers do not answer
        if (!keys.has(kid))
          throw new NoKeys(`the keys of ${iss} cannot be read: ${(e as Error)?.message ?? e}`);
      });
    }
    const key = keys.get(kid);
    if (!key) throw new Refused("signed by no key of the team");
    return key;
  };

  return {
    async check(jwt) {
      const parts = jwt.split(".");
      if (parts.length !== 3) throw new Refused("not a JWT");
      const [head, body, signature] = parts as [string, string, string];
      const { alg, kid } = jsonOf(head);
      if (alg !== "RS256" || typeof kid !== "string")
        throw new Refused("not signed as Access does");
      const key = await keyOf(kid);
      let sig: Uint8Array<ArrayBuffer>;
      try {
        sig = bytesOf(signature);
      } catch {
        throw new Refused("not a JWT");
      }
      const signed = new TextEncoder().encode(`${head}.${body}`);
      if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, signed)))
        throw new Refused("the signature is not the team's");
      const claims = jsonOf(body);
      const seconds = now() / 1000;
      if (claims.iss !== iss) throw new Refused("of another team");
      const aud = [claims.aud].flat().find((a) => auds.includes(a as string)) as string | undefined;
      if (aud === undefined) throw new Refused("for another application");
      if (!(typeof claims.exp === "number" && claims.exp > seconds)) throw new Refused("expired");
      if (claims.nbf !== undefined && !(Number(claims.nbf) <= seconds + SKEW_S))
        throw new Refused("not valid yet");
      return new AccessContext(aud, async () => {
        const res = await ask("get-identity", { cookie: `CF_Authorization=${jwt}` });
        if (!res.ok) {
          await res.body?.cancel();
          return undefined;
        }
        return (await res.json()) as AccessIdentity;
      });
    },
  };
}

type Ingress = (req: Request) => Promise<Response>;

/** `ingress`, whose requests have the `ctx.access` that `options` gives them. */
export function withAccess(
  ingress: Ingress,
  options: AccessOptions,
  config: AccessConfig | undefined,
  host: { fetch: typeof globalThis.fetch; now?: () => number; log?: (line: string) => void },
): Ingress {
  if (options === "dev") {
    const dev = config?.dev;
    if (!dev) return ingress; // as `wrangler dev` without the block: nobody signed in
    if (typeof dev.aud !== "string" || !dev.aud)
      throw new TypeError("access.dev.aud: the Access application's audience tag is required");
    return (req) => {
      accessOfRequest.set(
        req,
        new AccessContext(dev.aud, async () => dev.identity && structuredClone(dev.identity)),
      );
      return ingress(req);
    };
  }
  const verifier = accessVerifier(options, host.fetch, host.now);
  const refuse = (status: 403 | 503, text: string) =>
    new Response(text, { status, headers: { "cache-control": "no-store" } });
  return async (req) => {
    const jwt = req.headers.get(ACCESS_JWT_HEADER);
    if (!jwt) {
      if (options.required === false) return ingress(req);
      return refuse(403, "Sign in through Cloudflare Access to open this address.\n");
    }
    let access: AccessContext;
    try {
      access = await verifier.check(jwt);
    } catch (e) {
      if (e instanceof Refused)
        return refuse(403, `Cloudflare Access's token does not hold: ${e.message}.\n`);
      if (!(e instanceof NoKeys)) throw e;
      host.log?.(`cellb: Cloudflare Access: ${e.message}`);
      return refuse(503, "Cloudflare Access cannot be checked now. Try again in a moment.\n");
    }
    accessOfRequest.set(req, access);
    return ingress(req);
  };
}
