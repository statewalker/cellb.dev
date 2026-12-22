---
"@statewalker/cellb": minor
---

`cellb serve` writes a few more things on the wire as `workerd serve` does. A Worker's `101` answer whose headers hold text beyond ASCII sends the UTF-8 bytes of that text once, as every other answer does, where they went encoded twice (statewalker/cellb.dev#576), and its head starts with `Connection: Upgrade`, `Upgrade: websocket` and the accept key, in that order, as kj-hyper writes them.

A connection to `cellb serve` now waits 15 s for each request's head, as `workerd serve`'s (kj-hyper's header timeout): from its start, and again from the end of its last answer, then it closes without a word (statewalker/cellb.dev#575). An idle kept-alive connection used to close after 5 s (65 s on a celld-format node), so a client sending its next request 10 s later found it closed; a connection that sent nothing, or a head that never ended, was kept 60 s and then answered `408 Request Timeout`.

An encoded `text/event-stream` answer (`Content-Encoding: gzip` or `br`, a `Content-Type` whose type is `text/event-stream` in any case, with any parameters, last in its list) now goes out flushed after each write, as on `workerd serve` (statewalker/cellb.dev#573): each event reaches the client as soon as the Worker writes it, in the bytes and chunks workerd sends, where it waited in the compressor until the body ended. Other encoded bodies are flushed only at their end, as before.
