import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * The OPFS pool of a loaded id, where CellB kept its facets before each had a pool of its own
 * (facet-pools.ts): its name (statewalker/cellb.dev#251), or the former one where a pool of that
 * name exists and none of the other. It is kept as it is, so a rollback still finds it.
 */
export async function isolatePoolName(
  load: { storageName?: string; legacyStorageName?: string } | undefined,
  exists: (name: string) => Promise<boolean>,
): Promise<string> {
  const name = load?.storageName ?? "isolate";
  const legacy = load?.legacyStorageName;
  if (!legacy || legacy === name) return name;
  return !(await exists(name)) && (await exists(legacy)) ? legacy : name;
}

/** What names a facet's pool, by the facet's cell key in the host. */
export const facetDigest = (hostKey: string) => bytesToHex(sha256(utf8ToBytes(hostKey)));

/** The OPFS pool of the facet whose digest (facet-pools.ts) is `facet`. */
export const facetPoolName = (prefix: string, facet: string) =>
  `${prefix}-facet.${facet}`.replace(/[^\w.-]/g, "_");

/**
 * Whether the OPFS entry `entry` is one of the isolate pools of the fragment pool `pool`: a
 * current `.<pool>-ISO-<id>` or `.<pool>-ISO-facet.<digest>` (fragment ids are lowercase, so no other fragment's name begins so),
 * or a former `.<pool>-iso-<id>` whose `<id>` holds no `-shard-` (every other fragment's pool name
 * holds its own `-shard-<n>` after its id, so none is taken for this one's).
 */
export function isIsolatePoolOf(pool: string, entry: string): boolean {
  if (entry.startsWith(`.${pool}-ISO-`)) return true;
  const former = `.${pool}-iso-`;
  return entry.startsWith(former) && !entry.slice(former.length).includes("-shard-");
}
