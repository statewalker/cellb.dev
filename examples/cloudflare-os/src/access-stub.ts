// A local stand-in for Cloudflare Access (Zero Trust "self-hosted application").
//
// Cloudflare OS trusts Access through two variables and one header (workshop-backend/src/access.ts):
//   CF_ACCESS_ISS  the team URL; the backend fetches `${CF_ACCESS_ISS}/cdn-cgi/access/certs` (JWKS)
//   CF_ACCESS_AUD  the application's audience tag
//   cf-access-jwt-assertion  the RS256 JWT Access adds to every request it lets through
// The backend checks iss, aud and the signature, and takes the user from the `email` claim.
//
// So a local Access is two small things: an issuer that serves the JWKS, and a reverse proxy in
// front of the Workshop that signs a JWT for the current user and adds the header, WebSocket
// upgrades (`/api`) included. Who the user is comes from, in order: the `x-local-access-email`
// request header (scripts), the `local_access_email` cookie (set by `/cdn-cgi/access/login?email=`),
// or the default email. There is no login page: this is a development stand-in, not a gate.
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";

export interface AccessIssuer {
  /** The team URL to set as CF_ACCESS_ISS (no trailing slash). */
  iss: string;
  /** The audience to set as CF_ACCESS_AUD. */
  aud: string;
  /** Signs an Access JWT for `email`, as Access does after a sign-in. */
  sign(email: string): Promise<string>;
  /** Answers the issuer's own routes (the JWKS); null for anything else. */
  handle(url: URL): Response | null;
  close(): Promise<void>;
}

const KID = "local-access-key";

/**
 * The issuer. With `listen: false` it serves nothing itself and `handle()` answers for it, for a
 * runtime whose outbound `fetch` is intercepted (CellB on Node, wrangler's test harness); with a
 * port it is a real HTTP server, for a runtime that reaches loopback (wrangler dev).
 */
export async function startAccessIssuer(
  options: {
    aud?: string;
    /** The issuer URL to claim when not listening, e.g. "https://local.cloudflareaccess.com". */
    iss?: string;
    listen?: boolean;
    /** The port to listen on (0: one the OS picks). A fixed one lets CF_ACCESS_ISS be written once. */
    port?: number;
  } = {},
): Promise<AccessIssuer> {
  const aud = options.aud ?? "local-cloudflare-os";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" };
  const certs = { keys: [jwk], public_cert: { kid: KID }, public_certs: [] };
  const handle = (url: URL): Response | null =>
    url.pathname === "/cdn-cgi/access/certs"
      ? Response.json(certs, { headers: { "cache-control": "no-store" } })
      : null;

  let server: Server | undefined;
  let iss = options.iss ?? "https://local.cloudflareaccess.com";
  if (options.listen) {
    server = createServer((req, res) => {
      const answer = handle(new URL(req.url ?? "/", "http://issuer"));
      if (!answer) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      void answer.text().then((body) => res.end(body));
    });
    await new Promise<void>((ok) => server?.listen(options.port ?? 0, "127.0.0.1", ok));
    iss = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  return {
    iss,
    aud,
    handle,
    sign: (email) =>
      new SignJWT({ email, type: "app", identity_nonce: "local", country: "XX" })
        .setProtectedHeader({ alg: "RS256", kid: KID })
        .setIssuer(iss)
        .setAudience(aud)
        .setSubject(`local-${email}`)
        .setIssuedAt()
        .setExpirationTime("12h")
        .sign(privateKey),
    close: () => new Promise<void>((ok) => (server ? server.close(() => ok()) : ok())),
  };
}

export interface AccessProxy {
  /** The URL users and scripts open instead of the Workshop's. */
  url: string;
  close(): Promise<void>;
}

function emailOf(req: IncomingMessage, fallback: string): string {
  const header = req.headers["x-local-access-email"];
  if (typeof header === "string" && header) return header;
  const cookie = /(?:^|;\s*)local_access_email=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  return cookie ? decodeURIComponent(cookie) : fallback;
}

/**
 * A reverse proxy in front of `upstream` that adds `cf-access-jwt-assertion`. The Host header is
 * kept as the client sent it, because the Workshop compares the request's Origin with its own URL.
 */
export async function startAccessProxy(options: {
  upstream: string;
  issuer: AccessIssuer;
  defaultEmail?: string;
  port?: number;
}): Promise<AccessProxy> {
  const upstream = new URL(options.upstream);
  const fallback = options.defaultEmail ?? "admin@example.com";
  const target = { host: upstream.hostname, port: Number(upstream.port || 80) };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://proxy");
    if (url.pathname === "/cdn-cgi/access/login") {
      const email = url.searchParams.get("email") ?? fallback;
      res.writeHead(302, {
        location: url.searchParams.get("redirect_url") ?? "/",
        "set-cookie": `local_access_email=${encodeURIComponent(email)}; Path=/; HttpOnly`,
      });
      res.end();
      return;
    }
    if (url.pathname === "/cdn-cgi/access/logout") {
      res.writeHead(302, { location: "/", "set-cookie": "local_access_email=; Path=/; Max-Age=0" });
      res.end();
      return;
    }
    const jwt = await options.issuer.sign(emailOf(req, fallback));
    const forward = httpRequest(
      {
        ...target,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, "cf-access-jwt-assertion": jwt },
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    forward.on("error", (error) => {
      res.writeHead(502).end(`access proxy: ${error.message}`);
    });
    req.pipe(forward);
  });

  // WebSocket upgrades (`/api` is Cap'n Web over a WebSocket): replay the request head with the
  // header added, then splice the two sockets.
  server.on("upgrade", async (req, socket, head) => {
    const jwt = await options.issuer.sign(emailOf(req, fallback));
    const out = connect(target.port, target.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (req.rawHeaders[i]?.toLowerCase() === "cf-access-jwt-assertion") continue;
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      lines.push(`cf-access-jwt-assertion: ${jwt}`, "", "");
      out.write(lines.join("\r\n"));
      if (head.length) out.write(head);
      out.pipe(socket);
      socket.pipe(out);
    });
    const drop = () => {
      out.destroy();
      socket.destroy();
    };
    out.on("error", drop);
    socket.on("error", drop);
  });

  await new Promise<void>((ok) => server.listen(options.port ?? 0, "127.0.0.1", ok));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}
