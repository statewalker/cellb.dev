import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import {
  BINDING_KINDS,
  type BindingKind,
  bindingSupport,
  createProjectRuntime,
  HOST_DESCRIPTION_SCHEMA,
  hostDescription,
  KNOWN_COMPATIBILITY_FLAGS,
  loadProjectBindings,
  type ProjectHost,
  type WranglerConfig,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#198: a machine-readable description of what CellB supports, derived from
// the same table createProjectRuntime fills `unsupported` from, so the two never disagree.

/** A config that uses one binding kind, as small as wrangler takes it. */
const CONFIGS: Record<BindingKind, WranglerConfig> = {
  vars: { vars: { A: "a" } },
  durable_objects: {
    durable_objects: { bindings: [{ name: "O", class_name: "O" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["O"] }],
  },
  kv_namespaces: { kv_namespaces: [{ binding: "KV", id: "kv" }] },
  d1_databases: { d1_databases: [{ binding: "DB", database_name: "db", database_id: "db" }] },
  r2_buckets: { r2_buckets: [{ binding: "R2", bucket_name: "b" }] },
  queues: { queues: { producers: [{ binding: "Q", queue: "q" }], consumers: [{ queue: "q" }] } },
  workflows: { workflows: [{ binding: "WF", name: "wf", class_name: "Flow" }] },
  triggers: { triggers: { crons: ["0 * * * *"] } },
  assets: { assets: { directory: "public" } },
  services: { services: [{ binding: "OTHER", service: "other" }] },
  worker_loaders: { worker_loaders: [{ binding: "LOADER" }] },
  ai: { ai: { binding: "AI" } },
  containers: {
    containers: [{ class_name: "O" }],
    cellb: { containers: { O: { packages: [] } } },
  } as WranglerConfig,
  hyperdrive: { hyperdrive: [{ binding: "H", id: "h" }] } as WranglerConfig,
  vectorize: { vectorize: [{ binding: "V", index_name: "v" }] } as WranglerConfig,
  analytics_engine_datasets: {
    analytics_engine_datasets: [{ binding: "AE" }],
  } as WranglerConfig,
  browser: { browser: { binding: "B" } } as WranglerConfig,
  send_email: { send_email: [{ name: "MAIL" }] } as WranglerConfig,
  dispatch_namespaces: {
    dispatch_namespaces: [{ binding: "D", namespace: "d" }],
  } as WranglerConfig,
  mtls_certificates: {
    mtls_certificates: [{ binding: "M", certificate_id: "c" }],
  } as WranglerConfig,
  pipelines: { pipelines: [{ binding: "P", pipeline: "p" }] } as WranglerConfig,
  images: { images: { binding: "I" } } as WranglerConfig,
  version_metadata: { version_metadata: { binding: "VM" } } as WranglerConfig,
  secrets_store_secrets: {
    secrets_store_secrets: [{ binding: "S", store_id: "s", secret_name: "s" }],
  } as WranglerConfig,
};

class O {}
class Flow {}
const module = {
  O,
  Flow,
  default: { fetch: () => new Response("ok"), queue() {}, scheduled() {} },
};

async function unsupportedFor(kind: BindingKind, host: Partial<ProjectHost>) {
  const config = { name: "w", compatibility_date: "2025-06-01", ...CONFIGS[kind] };
  const project = createProjectRuntime(
    config,
    module as never,
    {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
      bindings: await loadProjectBindings(config),
      ...host,
    } as ProjectHost,
  );
  await project.runtime.close();
  return project.unsupported;
}

const FULL: Partial<ProjectHost> = {
  ai: { baseUrl: "http://127.0.0.1:1/v1", model: "m" } as never,
  containers: {} as never,
  services: (() => undefined) as never,
  loadModules: (() => ({})) as never,
};

describe("P85 host description", () => {
  it("covers every binding kind, each with a config that uses it", () => {
    expect(Object.keys(CONFIGS).sort()).toEqual([...BINDING_KINDS].sort());
  });

  for (const [label, host] of [
    ["a bare host", {}],
    ["a host with ai, containers, services and a module loader", FULL],
  ] as const) {
    it(`agrees with unsupported for every binding kind (${label})`, async () => {
      const support = bindingSupport(host);
      for (const kind of BINDING_KINDS) {
        const reported = (await unsupportedFor(kind, host)).filter((u) => u.startsWith(kind));
        expect(reported.length === 0, `${kind}: ${reported.join("; ")}`).toBe(
          support[kind].supported,
        );
      }
    });
  }

  it("is a versioned document: runtime, version, bindings, flags", async () => {
    const d = await hostDescription({ runtime: "cellb-node", host: FULL });
    expect(d.$schema).toBe(HOST_DESCRIPTION_SCHEMA);
    expect(d.runtime).toBe("cellb-node");
    expect(typeof d.version).toBe("string");
    expect(d.bindings.kv_namespaces).toEqual({ supported: true });
    expect(d.bindings.hyperdrive.supported).toBe(false);
    expect(d.supported).toContain("durable_objects");
    expect(d.unsupported).toContain("vectorize");
    expect(d.compatibilityFlags).toEqual([...KNOWN_COMPATIBILITY_FLAGS]);
    // Without the optional capabilities, what depends on them is unsupported, with the reason.
    const bare = await hostDescription({ runtime: "cellb-node", host: {} });
    expect(bare.bindings.ai).toEqual({ supported: false, requires: expect.any(String) });
    expect(bare.unsupported).toContain("containers");
  });

  it("does not report kinds a normalized config leaves empty (as the Vite plugin writes it)", async () => {
    const empty = Object.fromEntries(
      [
        "hyperdrive",
        "vectorize",
        "analytics_engine_datasets",
        "send_email",
        "dispatch_namespaces",
        "mtls_certificates",
        "pipelines",
        "secrets_store_secrets",
      ].map((k) => [k, []]),
    );
    const project = createProjectRuntime(
      { name: "w", ...empty, images: {} } as WranglerConfig,
      module as never,
      { openSql: nodeSqliteOpener(), files: new MemFilesApi() } as ProjectHost,
    );
    expect(project.unsupported).toEqual([]);
    await project.runtime.close();
  });

  it("knows the compatibility flags createProjectRuntime takes, and reports others", async () => {
    for (const flag of KNOWN_COMPATIBILITY_FLAGS) {
      const project = createProjectRuntime(
        { name: "w", compatibility_flags: [flag] },
        module as never,
        { openSql: nodeSqliteOpener(), files: new MemFilesApi() } as ProjectHost,
      );
      expect(project.unsupported, flag).toEqual([]);
      await project.runtime.close();
    }
  });
  // statewalker/cellb.dev#182: class migrations CellB does not apply yet are reported, never ignored.
  it("reports renamed_classes and deleted_classes migrations as unsupported", async () => {
    const project = createProjectRuntime(
      {
        name: "w",
        durable_objects: { bindings: [{ name: "O", class_name: "O" }] },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["O", "Old", "Gone"] },
          { tag: "v2", renamed_classes: [{ from: "Old", to: "New" }], deleted_classes: ["Gone"] },
        ],
      } as WranglerConfig,
      module as never,
      { openSql: nodeSqliteOpener(), files: new MemFilesApi() } as ProjectHost,
    );
    await project.runtime.close();
    expect(project.unsupported).toEqual([
      "migrations.renamed_classes (Old → New)",
      "migrations.deleted_classes (Gone: its objects and their storage are kept)",
    ]);
  });
});
