---
"@statewalker/cellb": minor
---

`cellb serve` writes a few more things on the wire as `workerd serve` does. A Worker's `101` answer whose headers hold text beyond ASCII sends the UTF-8 bytes of that text once, as every other answer does, where they went encoded twice (statewalker/cellb.dev#576), and its head starts with `Connection: Upgrade`, `Upgrade: websocket` and the accept key, in that order, as kj-hyper writes them.
