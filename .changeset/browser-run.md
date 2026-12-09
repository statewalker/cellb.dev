---
"@statewalker/cellb": minor
---

Browser Run: the `browser` binding (`env.BROWSER`) on a CDP browser endpoint the host names, such as Kitesurf's `/devtools/browser`. `@cloudflare/puppeteer` runs unchanged (`launch`, `acquire`/`connect`, `sessions`, `history`, `limits`, screenshots and PDFs), and the binding's RPC methods are provided. Without the host's `browser` option the binding is still reported unsupported.
