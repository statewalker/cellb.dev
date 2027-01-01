/**
 * A project's bundle kept in a folder between loads (`loadProject`'s `prepared`, `prepareProject`;
 * statewalker/cellb.dev#720): bundling a large Worker with esbuild takes longer than all the rest
 * of its start, for the same text each time.
 *
 *   <folder>/worker-<hash>.mjs   the bundle, with marks where a load's own keys go
 *   <folder>/prepared.json       what it was made from: written last, so a folder that has it is whole
 *
 * It is taken only if it would be made the same: by the same build of CellB and esbuild, with the
 * same options, from files of the same content: the modules that went into it, and the files that
 * say which modules those are (RESOLUTION_FILES), in the folders above its main module. A module
 * that would take another's place with none of these changed (a file added, a package linked by
 * hand) is not noticed. One folder keeps one project. Its code
 * runs as the host: the folder is the host's own, as the project's is.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Metafile } from "esbuild";

const MANIFEST = "prepared.json";

interface Manifest {
  /** The options, CellB and esbuild it was made with (the caller's text, hashed). */
  key: string;
  /** The bundle's file in the folder. */
  worker: string;
  /** Whether its computed `import()`s were routed (node-project.ts's routeBundleImports). */
  routed: boolean;
  /** Every file it was made from, by absolute path: the SHA-256 of its bytes, null if absent. */
  files: Record<string, string | null>;
  /** The files it does not hold itself (module-rules.ts's RuleFiles), as `<rule type>:<path>`. */
  held: string[];
}

/** What decides which files a project's imports name: a package upgraded, a path mapped. */
const RESOLUTION_FILES = [
  "package.json",
  "tsconfig.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
];

/** RESOLUTION_FILES in the folder of `main` and in those above it, whether there or not. */
function resolutionFiles(main: string): string[] {
  const files: string[] = [];
  for (let dir = dirname(main); ; dir = dirname(dir)) {
    for (const name of RESOLUTION_FILES) files.push(join(dir, name));
    if (dirname(dir) === dir) return files;
  }
}

const readIfThere = (path: string): Buffer | undefined =>
  existsSync(path) ? readFileSync(path) : undefined;

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/**
 * A key of one load, which its bundle's text names its entries of the realm's registries by. All
 * keys of a kind have one length, so a kept bundle's marks are replaced in place.
 */
export const loadKey = (kind: string): string => kind + randomUUID().replaceAll("-", "");

/** What stands for a key in a kept bundle: no load's key (they are hexadecimal). */
const markOf = (key: string) => key[0] + "keptbundle".repeat(4).slice(0, key.length - 1);

/** Replaces each `from` by `to`, of the same length, in place. */
function replaceKeys(text: Buffer, pairs: readonly (readonly [from: string, to: string])[]): void {
  for (const [from, to] of pairs)
    for (let at = text.indexOf(from); at >= 0; at = text.indexOf(from, at + to.length))
      text.write(to, at, "latin1");
}

/** The files on disk that went into a build: its modules, and those a module rule names. */
function filesOf(metafile: Metafile): string[] {
  const files = new Set<string>();
  for (const input of Object.keys(metafile.inputs)) {
    const path = resolve(/^cellb-rule-[A-Za-z]+:(.*)$/s.exec(input)?.[1] ?? input);
    if (existsSync(path)) files.add(path); // else a module CellB wrote: its options say all of it
  }
  return [...files].sort();
}

/** Whether `folder` holds a bundle, of this project as it is or not. */
export const holdsPrepared = (folder: string): boolean => existsSync(join(folder, MANIFEST));

/**
 * Writes the bundle kept in `folder` to `out`, with this load's `keys`, if it is the one `key` and
 * the files' present content would make. Undefined when it is not, or there is none.
 */
export function takePrepared(
  folder: string,
  key: string,
  keys: readonly string[],
  out: string,
): { routed: boolean; held: Map<string, Uint8Array> } | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(folder, MANIFEST), "utf8")) as Manifest;
    if (manifest.key !== sha256(key)) return undefined;
    const held = new Map<string, Uint8Array>();
    for (const [path, hash] of Object.entries(manifest.files)) {
      const bytes = readIfThere(path);
      if ((bytes ? sha256(bytes) : null) !== hash) return undefined;
      // The very bytes compared: a module evaluated later gets them, whatever the file is then.
      if (bytes)
        for (const name of manifest.held)
          if (name.slice(name.indexOf(":") + 1) === path) held.set(name, bytes);
    }
    const text = readFileSync(join(folder, manifest.worker));
    replaceKeys(
      text,
      keys.map((k) => [markOf(k), k]),
    );
    writeFileSync(out, text);
    return { routed: manifest.routed, held };
  } catch {
    return undefined; // no such folder or file, or one that is not whole
  }
}

/**
 * Keeps the bundle at `out`, made with `key` from `metafile`'s files since `started` (ms), in
 * `folder`; not if one of them was written since, for the bundle may hold what it was before.
 * Throws when the folder cannot be written.
 */
export function keepPrepared(
  folder: string,
  key: string,
  keys: readonly string[],
  out: string,
  made: { routed: boolean; metafile: Metafile; started: number; main: string; held: string[] },
): void {
  const files = [...filesOf(made.metafile), ...resolutionFiles(made.main)];
  if (files.some((f) => existsSync(f) && statSync(f).mtimeMs >= made.started)) return;
  const text = readFileSync(out);
  replaceKeys(
    text,
    keys.map((k) => [k, markOf(k)]),
  );
  const manifest: Manifest = {
    key: sha256(key),
    worker: `worker-${sha256(text).slice(0, 16)}.mjs`,
    routed: made.routed,
    files: Object.fromEntries(
      files.map((f) => {
        const bytes = readIfThere(f);
        return [f, bytes ? sha256(bytes) : null];
      }),
    ),
    held: made.held,
  };
  mkdirSync(folder, { recursive: true });
  // Each written whole, then renamed: a load at the same time reads the old one or the new one.
  const write = (name: string, data: string | Uint8Array) => {
    const part = join(folder, `${name}.${randomUUID()}.part`);
    try {
      writeFileSync(part, data);
      renameSync(part, join(folder, name));
    } finally {
      rmSync(part, { force: true });
    }
  };
  write(manifest.worker, text);
  write(MANIFEST, JSON.stringify(manifest));
  for (const name of readdirSync(folder))
    if (/^worker-[0-9a-f]{16}\.mjs$/.test(name) && name !== manifest.worker)
      rmSync(join(folder, name), { force: true });
}
