// An app image's config as a ContainerSpec (ADR app-images-as-git-layers, section 3): the image's
// files are mounted read-only at `mountPath`, and `cmd` is appended to `entrypoint` as Docker
// runs it, so an image starts the same command on every runtime.
import type { ContainerSpec } from "../engine.ts";

/** Where an image is mounted when its manifest names no `mountPath` (the ADR's answer 2). */
export const DEFAULT_MOUNT_PATH = "/app";

/**
 * How a container starts from an image: `image.json`'s `config` (vcs-images' `ImageConfig`),
 * `ContainerSpec`'s fields plus `cmd` and `mountPath`.
 */
export interface ImageConfig {
  entrypoint?: string[];
  cmd?: string[];
  env?: Record<string, string>;
  workdir?: string;
  packages?: string[];
  mountPath?: string;
}

/**
 * The command a container of the image runs: `entrypoint` followed by `cmd` (Docker's ENTRYPOINT
 * and CMD); undefined when the image names none.
 */
export function imageCommand(config: ImageConfig): string[] | undefined {
  const argv = [...(config.entrypoint ?? []), ...(config.cmd ?? [])];
  return argv.length ? argv : undefined;
}

/**
 * The spec of a container of the image whose files are registered as mount `mountId`: the image's
 * files read-only at `mountPath` (default `/app`), its command, environment, working directory and
 * packages. `spec` (the class's own image, a run's options) extends it: its packages are added,
 * its env is merged over the image's, and its entrypoint, workdir and files win (an explicit
 * entrypoint replaces the image's whole command, as `docker run --entrypoint` does).
 */
export function imageContainerSpec(
  config: ImageConfig,
  mountId: number,
  spec: Partial<Omit<ContainerSpec, "image">> = {},
): ContainerSpec {
  const packages: ContainerSpec["packages"] = [...(config.packages ?? [])];
  for (const p of spec.packages ?? []) if (!packages.includes(p)) packages.push(p);
  const out: ContainerSpec = { ...spec, packages };
  const entrypoint = spec.entrypoint ?? imageCommand(config);
  if (entrypoint) out.entrypoint = entrypoint;
  if (config.env || spec.env) out.env = { ...config.env, ...spec.env };
  const workdir = spec.workdir ?? config.workdir;
  if (workdir !== undefined) out.workdir = workdir;
  out.mounts = [
    { path: config.mountPath ?? DEFAULT_MOUNT_PATH, id: mountId, readOnly: true },
    ...(spec.mounts ?? []),
  ];
  return out;
}
