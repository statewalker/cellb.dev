---
"@statewalker/cellb": minor
---

Errors cross every boundary as workerd 1.20261217.1 serializes them, in the mode the Worker's
compatibility settings choose: `enhanced_error_serialization` (on from compatibility date
2026-04-21, off with `legacy_error_serialization`), by date and by flag, on Node and in Chromium
(statewalker/cellb.dev#350):

- `structuredClone()`, Durable Object storage values, V8 queue messages, WebSocket attachments,
  JS RPC (arguments and results across service bindings, Durable Object stubs, `ctx.exports`, a
  Worker Loader's entrypoints and RpcTargets), Workflows (a step's results and errors, what
  `run()` throws) and the cancel reason of a stream sent over RPC.
- With the flag, an error is written in workerd's own encoding: its type (EvalError, URIError,
  AggregateError and SuppressedError too), a custom `name` and its own properties are kept;
  across JS RPC and as a stream's cancel reason it arrives without the sender's stack, and a
  DOMException keeps its own properties. Without it, V8's encoding: the type by name (others
  become `Error`), the message, the stack and the cause, nothing else.
- What a JS RPC callee throws, or its `fetch()` fails with, reaches the caller as workerd tunnels
  it: `remote: true`; without the flag rebuilt from its description (a custom name becomes part
  of the message: `Error: MyError: m`, with the caller's stack), with it a copy without the
  sender's stack. A Durable Object's RPC errors carry `durableObjectId` with the flag, and those
  of an RpcTarget it returned in both modes. A stream canceled over RPC without the flag gets
  workerd's own reason ("ReadableStream sent over RPC was canceled or released by the remote
  execution context.").

A Worker Loader's code follows its own `compatibilityDate` and `compatibilityFlags`
(`WorkerCode`), compiled as workerd compiles them: `nodejs_compat` and `nodejs_compat_v2` (its
`process`, `Buffer`, `global`, `setImmediate`, `clearImmediate`), `cache_option_enabled` and
`enhanced_error_serialization`. `getDurableObjectClass(name, { props })` gives `props` to
`ctx.props` of each facet made of the class.

`cache_option_enabled` (on from 2024-11-11, off with `cache_option_disabled`), for a project and
for loaded code: without it, `new Request()` and the global `fetch()` refuse a RequestInit's
`cache` as workerd does (`The 'cache' field on 'RequestInitializerDict' is not implemented.`); a
Request given as the init passes.

Stored values keep workerd's encodings (V8's error tag, workerd's host tags 10 and 24), which
CellB 0.29 already reads: nothing is migrated, and an older CellB still reads what this one
stores (it drops a legacy error's `cause`).
