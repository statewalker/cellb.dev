---
"@statewalker/cellb": minor
---

More of what Worker code sees is workerd 1.20261217.1's (statewalker/cellb.dev#274):

- `connect()` to an address the network refuses, at port 80 or 443 (as `host:80` or
  `{ hostname, port: 443 }`), rejects with workerd's error and its hint: "… It looks like you
  might be trying to connect to a HTTP-based service — consider using fetch instead".

Nothing stored changes.
