---
"@statewalker/cellb": minor
---

`cellb serve` writes a few more things on the wire as `workerd serve` does. A Worker's `101` answer whose headers hold text beyond ASCII sends the UTF-8 bytes of that text once, as every other answer does, where they went encoded twice (statewalker/cellb.dev#576), and its head starts with `Connection: Upgrade`, `Upgrade: websocket` and the accept key, in that order, as kj-hyper writes them.

A connection to `cellb serve` now waits 15 s for each request's head, as `workerd serve`'s (kj-hyper's header timeout): from its start, and again from the end of its last answer, then it closes without a word (statewalker/cellb.dev#575). An idle kept-alive connection used to close after 5 s (65 s on a celld-format node), so a client sending its next request 10 s later found it closed; a connection that sent nothing, or a head that never ended, was kept 60 s and then answered `408 Request Timeout`.
