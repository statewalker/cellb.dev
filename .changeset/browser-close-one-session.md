---
"@statewalker/cellb": patch
---

Browser Run: `browser.close()` ends the caller's session only, as on Cloudflare. The binding answers `Browser.close` itself instead of passing it to the engine, so a Chrome endpoint shared by every session no longer quits after the first `browser.close()`; ending a session closes the targets and browser contexts it created.
