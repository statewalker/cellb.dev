---
"@statewalker/cellb": patch
---

Structured clone and RPC now accept typed array subclasses such as Node's `Buffer`, cloning them as their base typed array as V8 does, instead of failing with "Buffer could not be cloned".
