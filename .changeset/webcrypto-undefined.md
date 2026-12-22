---
"@statewalker/cellb": patch
---

In a browser, WebCrypto takes an algorithm's `undefined` members as absent, as workerd and Node.js
do: AES-GCM's `additionalData` and `tagLength`, RSA-OAEP's `label`, HMAC's `length`. Chromium
refused them, so a Worker that encrypts with `additionalData: undefined` failed only there
(statewalker/cellb.dev#655).
