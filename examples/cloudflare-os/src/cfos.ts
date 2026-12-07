// What both runners need from a Cloudflare OS checkout: where it is, its backend's Wrangler
// configuration as `run-dev-server.ts` would make it for local use, and the backend bundled by
// Wrangler (the backend's own build: capnweb-validate, text modules, aliases).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const HERE = dirname(fileURLToPath(import.meta.url));
export const EXAMPLE_DIR = resolve(HERE, "..");

/** The Cloudflare OS checkout: CLOUDFLARE_OS_DIR, else `.cloudflare-os` (scripts/checkout.ts). */
export function cfosDir(): string {
  const dir = resolve(process.env.CLOUDFLARE_OS_DIR ?? join(EXAMPLE_DIR, ".cloudflare-os"));
  if (!existsSync(join(dir, "packages", "workshop-backend", "wrangler.jsonc"))) {
    throw new Error(
      `No Cloudflare OS checkout at ${dir}: run \`node scripts/checkout.ts\` or set CLOUDFLARE_OS_DIR`,
    );
  }
  return dir;
}

export type WranglerConfig = Record<string, unknown> & {
  name: string;
  main: string;
  vars?: Record<string, unknown>;
  services?: unknown[];
  migrations?: unknown[];
  assets?: Record<string, unknown>;
};

export interface BackendOptions {
  /** The URL users open, as PUBLIC_BASE_URL (OAuth redirects, share links). */
  publicBaseUrl: string;
  /** More vars: CF_ACCESS_*, CF_AI_GATEWAY*, … */
  vars?: Record<string, unknown>;
}

/**
 * The backend's config for a local run, as run-dev-server.ts writes it with
 * `--serve-frontend-assets`, without gatekeepers: the Workshop works with none (a user then has no
 * connected accounts), and a gatekeeper is a separate Worker bound with an entrypoint and props.
 */
export function backendConfig(dir: string, options: BackendOptions): WranglerConfig {
  const backendDir = join(dir, "packages", "workshop-backend");
  const config = parse(readFileSync(join(backendDir, "wrangler.jsonc"), "utf8")) as WranglerConfig;
  config.main = join(backendDir, config.main);
  config.build = { ...(config.build as object), cwd: backendDir };
  config.vars = {
    ...config.vars,
    ADMINS: ["admin"],
    WORKSHOP_ENVIRONMENT: "development",
    PUBLIC_BASE_URL: options.publicBaseUrl,
    ...options.vars,
  };
  config.services = [];
  config.assets = {
    directory: join(dir, "packages", "workshop-frontend", "dist"),
    not_found_handling: "single-page-application",
    run_worker_first: ["/api", "/api/*", "/blueprint-screenshot/*"],
  };
  return config;
}

/** Runs `pnpm run-local`'s build steps that the backend needs (dependencies, typed-storage, the frontend). */
export function prepareCheckout(dir: string, options: { access?: boolean } = {}): void {
  // The frontend signs in through Cloudflare Access only when built with VITE_CF_ACCESS_MODE
  // (workshop-frontend's useAuth.ts); otherwise it shows its password form.
  const env = { ...process.env, VITE_CF_ACCESS_MODE: options.access ? "true" : "false" };
  const pnpm = (args: string[]) => execFileSync("pnpm", args, { cwd: dir, stdio: "inherit", env });
  if (!existsSync(join(dir, "node_modules"))) pnpm(["install", "--frozen-lockfile"]);
  pnpm(["exec", "vp", "run", "--cache", "@gadgets/typed-storage#build"]);
  pnpm(["exec", "vp", "run", "--cache", "@gadgets/workshop-frontend#build:assets"]);
  execFileSync(process.execPath, ["scripts/build-bundled-blueprints.ts"], {
    cwd: join(dir, "packages", "workshop-backend"),
    stdio: "inherit",
  });
}

/**
 * The backend bundled by Wrangler (`wrangler deploy --dry-run --outdir`), which runs the backend's
 * own build command first. Returns the folder: `server.js` and its text modules.
 */
export function bundleBackend(dir: string, config: WranglerConfig, outDir: string): string {
  mkdirSync(outDir, { recursive: true });
  const configPath = join(outDir, "..", "wrangler.bundle.json");
  writeFileSync(configPath, JSON.stringify({ ...config, assets: undefined }, null, 2));
  execFileSync(
    "pnpm",
    ["exec", "wrangler", "deploy", "--dry-run", "--outdir", outDir, "-c", configPath],
    { cwd: dir, stdio: ["ignore", "ignore", "inherit"] },
  );
  return outDir;
}
