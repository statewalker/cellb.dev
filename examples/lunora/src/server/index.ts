// Lunora's examples/todo-app Worker entry (anolilab/lunora, Apache-2.0), as Lunora's celld target
// needs it: codegen for `target: "celld"` omits the admin revocation store
// (`platform_unsupported_feature`: celld has no named admin tokens), so this entry binds only the
// shard. Otherwise unchanged.
import type { ExecutionContextLike, ShardNamespaceLike } from "lunorash/runtime";
import { createWorker } from "lunorash/runtime";

import { createShardDO } from "../../lunora/_generated/shard.js";

// A loader, not the document: only Studio's API route reads it, so no ordinary request evaluates it.
const openApiSpec = (): Promise<unknown> =>
  import("../../lunora/_generated/openapi.js").then((module) => module.openApiSpec);

export const ShardDO = createShardDO();

interface Env {
  SHARD: ShardNamespaceLike;
}

let worker: ReturnType<typeof createWorker> | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    worker ??= createWorker({ openApiSpec, shardDO: env.SHARD });
    return worker.fetch(request, env, ctx);
  },
};
