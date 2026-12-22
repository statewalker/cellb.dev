---
"@statewalker/cellb": minor
---

A Cache API match of a body stored compressed (`Content-Encoding: gzip` or `br`) goes out of `cellb serve` as it was stored, with its `Content-Length`, as `workerd serve` sends it, where it was decoded and compressed again, chunked (statewalker/cellb.dev#607). Worker code still reads it decoded. Nothing stored changes.

`fetch()`, a Fetcher, a service binding, `ctx.exports` and a Durable Object's stub take `encodeResponseBody` as workerd's Request does (statewalker/cellb.dev#608): `"manual"` gives the answer's body as the far side sends it, still in its `Content-Encoding`, and a server sends such an answer on as it is; a Request made with it, used as an init or cloned, keeps it, one made from it as its input does not; any value other than `"automatic"` or `"manual"` throws `TypeError: encodeResponseBody: unexpected value: <value>`, checked after `cf`. A `fetch()` to the network still reads its answer decoded, since the host's `fetch()` gives no way to the bytes it received.
