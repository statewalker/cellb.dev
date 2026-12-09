# Browser Run

The `browser` binding (`env.BROWSER`, Cloudflare's Browser Run, formerly Browser Rendering) runs on
a CDP browser endpoint the host adapter names. [Kitesurf](https://github.com/cloudflare/kitesurf),
Cloudflare's browser engine Worker, is the engine CellB is tested with. A Chrome started with
`--remote-debugging-port` and `--remote-allow-origins='*'` works too (Chrome refuses DevTools
connections that send an `Origin`, as the binding does): its endpoint is the
`webSocketDebuggerUrl` of `/json/version`. Each session is one connection to that endpoint; on
Kitesurf that is one browser, on Chrome one browser shared by every session.
`@cloudflare/puppeteer` runs unchanged: `launch`, `acquire` and `connect`, `sessions`, `history`
and `limits`.

```jsonc
{ "name": "p95", "main": "index.js", "browser": { "binding": "BROWSER" } }
```

```ts
const p = await loadNodeProject(dir, {
  openSql: nodeSqliteOpener(),
  files: new MemFilesApi(),
  browser: { endpoint: "ws://127.0.0.1:8787/devtools/browser" }, // Kitesurf's CDP endpoint
});
```

Kitesurf's Docker image serves that endpoint (no Cloudflare account needed):

```bash
docker run --rm -p 127.0.0.1:8787:8787 ghcr.io/cloudflare/kitesurf
```

`loadProject`, `browserProjectRuntime`, `startProjectShards` and the tab hosts take the same
`browser` option. Without it the binding is reported in `unsupported`.

## What the binding answers

| Request | Answer |
|---|---|
| `POST /v1/devtools/browser?keep_alive=…` (acquire) | `{ sessionId }`: a browser opened on the engine |
| `GET /v1/devtools/browser/<sessionId>` with `Upgrade: websocket` | a WebSocket that relays CDP both ways; 404 for an unknown or ended session, 409 while another connection holds it |
| `GET /v1/devtools/browser?browser=kitesurf` with `Upgrade: websocket` | a session of its own, ended with its connection |
| `DELETE /v1/devtools/browser/<sessionId>` | ends the session |
| `GET /v1/sessions`, `/v1/history`, `/v1/limits` | the open sessions, the last 100 ended ones, and the limits, in Browser Run's shapes |
| RPC: `acquire`, `launch`, `connectSession`, `getSession`, `listSessions`, `history`, `limits`, `closeSession` | as on Cloudflare |

- **Keep-alive:** a session with no connection closes after `keep_alive` (60 s by default, 10 min
  at most), with `closeReasonText: "BrowserIdle"`. The engine closing the socket ends it at once.
- **`browser.close()` ends one session:** the binding answers `Browser.close` itself and ends the
  session (`closeReasonText: "NormalClosure"`), as Cloudflare does, rather than passing it on: on
  a Chrome shared by every session, it would quit the browser for all of them. Ending a session
  closes the targets and browser contexts it created, through the browser or a page's session,
  and the pages those pages opened (popups, links to a new tab) when the client discovers targets,
  as puppeteer does. A page it only attached to is left open.
- **Concurrent sessions:** 10 by default (`browser.maxConcurrentSessions`). An acquire beyond the
  limit gets 429.
- **PDFs through a stream:** `page.pdf()` and `page.createPDFStream()` ask for
  `Page.printToPDF` with `transferMode: "ReturnAsStream"`. Kitesurf answers with the PDF inline,
  so the binding keeps it and serves `IO.read` and `IO.close` on a handle of its own, as Chrome does.

Not provided: Live View, quick actions (`/screenshot`, `/pdf` and the rest of the REST API),
recordings, `lab` and `outboundByHost`. Guardrails and `location` are accepted, not enforced.

## How it is checked

- `test/p95-browser-run.test.ts` runs against a fake CDP engine: acquire, reconnect, keep-alive,
  sessions, history and limits, direct sessions, the RPC methods, PDFs through a stream, and the
  report without an engine.
- `test/p95-browser-run-kitesurf.test.ts` runs against real Kitesurf when `KITESURF_ENDPOINT`
  names its endpoint: a page target, a flattened session, `Runtime.evaluate` and a PDF through
  `IO.read`.
- `@cloudflare/puppeteer` 2.0.1 was run by hand on Kitesurf 2026.12.3: `launch`, `setContent`,
  `$eval`, `version`, `sessions`, `screenshot` and `pdf`.
