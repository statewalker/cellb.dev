---
"@statewalker/cellb": minor
---

An unmodified app served by a root project in a browser tab opens WebSockets to it (statewalker/statewalker-root#778). `installProjectRouter({ root: { pageScript } })` inserts a script into the project's HTML pages that routes the page's same-origin sockets through the ServiceWorker, which cannot intercept the network's. The script is the package's `dist/page-websocket.global.js` (`@statewalker/cellb/page-websocket.global.js`); `@statewalker/cellb/page` exports `installPageWebSocket` for pages that install it themselves.
