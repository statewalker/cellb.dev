---
"@statewalker/cellb": minor
---

A Worker's `Request` holds the very `AbortSignal` it is given, as workerd's does (statewalker/cellb.dev#610): `new Request(url, { signal }).signal === signal`, and a copy (`new Request(request)`), a clone and a request given one as its init keep it, so a listener or a property set on `request.signal` is on the signal given. CellB's was the host Request's own signal, which follows the given one: it aborted alike, but was another object. A request made without a signal holds its own, which never aborts and which a copy or a clone does not take (`signal: null` drops one); an incoming request's signal is kept by its copies from 2026-11-17 (`enable_request_signal`), not before, where workerd's incoming request holds none.
