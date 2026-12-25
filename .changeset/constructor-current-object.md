---
"@statewalker/cellb": patch
---

In a browser, a Durable Object that another object's event creates can read its own SQL storage in its constructor. CellB took the creating object for the current one, so the new object's cursors were refused ("Cannot perform I/O on behalf of a different Durable Object"). Node and Chromium with `AsyncContext` were not affected.
