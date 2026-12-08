---
"@statewalker/cellb": minor
---

The Images binding (`env.IMAGES`, wrangler `images: { binding }`), as workerd's: `info()` reads the image's header on every host; `input().transform().output()` resizes, rotates, flips and re-encodes with `OffscreenCanvas` in a browser tab and with sharp (a new optional peer dependency) in Node, as `wrangler dev` does. Errors are workerd's `ImagesError`s (`IMAGES_TRANSFORM_ERROR 9412: …` for bytes that are not an image). Astro's Cloudflare adapter declares this binding by default for its `/_image` endpoint, so EmDash 1.7.1 and other Astro sites load with nothing unsupported (statewalker/cellb.dev#396).
