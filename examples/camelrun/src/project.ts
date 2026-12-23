// CamelRun's self-host build as a project cellb loads: its bundle (scripts/checkout.ts made it) and
// its own configuration for celld, with this example's secrets.
import { randomBytes, webcrypto } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "jsonc-parser";

export const EXAMPLE_DIR = resolve(import.meta.dirname, "..");
/** The checkout: `.camelrun`, or CAMELRUN_DIR. */
export const CHECKOUT = resolve(process.env.CAMELRUN_DIR ?? join(EXAMPLE_DIR, ".camelrun"));
const BUNDLE = join(CHECKOUT, "v2/dist/self-host");
export const hasBundle = () => existsSync(join(BUNDLE, "index.js"));

/** The secrets CamelRun needs. Random: what a server stored opens again only with the same ones. */
export async function newSecrets(): Promise<Record<string, string>> {
  // CamelRun signs its tools' identity with it: Ed25519, with a `kid` it publishes.
  const { privateKey } = (await webcrypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const signingKey = {
    ...(await webcrypto.subtle.exportKey("jwk", privateKey)),
    kid: randomBytes(8).toString("hex"),
  };
  return {
    ADMIN_SECRET: randomBytes(24).toString("base64url"),
    VAULT_SECRET: randomBytes(32).toString("base64url"),
    TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify(signingKey),
  };
}

/** Writes the project into `dir`: the bundle, and `wrangler.json` with `vars` over CamelRun's own. */
export function writeProject(dir: string, vars: Record<string, string>): void {
  if (!hasBundle()) throw new Error(`no CamelRun build in ${BUNDLE}: run \`pnpm checkout\` first`);
  const config = parse(readFileSync(join(CHECKOUT, "v2/self-host/wrangler.celld.jsonc"), "utf8"));
  delete config.$schema;
  // The container that runs an agent's `bash`: this example gives cellb no container engine.
  delete config.containers;
  config.main = "index.js";
  config.vars = { ...config.vars, ...vars };
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(BUNDLE))
    if (/\.(js|wasm)$/.test(name)) copyFileSync(join(BUNDLE, name), join(dir, name));
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config, null, 2));
}
