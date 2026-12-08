// env.IMAGES in a browser tab (statewalker/cellb.dev#396): info() reads the header, transforms
// run on OffscreenCanvas in the project's worker.
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAACgAAAAUCAYAAAD/Rn+7AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAP0lEQVRIie2UQQ0AQAzCpqT+peDqTgZb0gf/pgEm8DZn2gAREA1S71kcCRqk3rV41GiQlZk2QAREg9R7lssj+dGaSbtafuyaAAAAAElFTkSuQmCC",
  ),
  (c) => c.charCodeAt(0),
); // 40×20
const stream = (b) => new Blob([b]).stream();
const caught = (p) =>
  p.then(
    () => ({ ok: true }),
    (e) => ({ code: e.code, message: e.message }),
  );

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/info") return Response.json(await env.IMAGES.info(stream(PNG)));
    if (pathname === "/webp") {
      // What @astrojs/cloudflare's /_image endpoint does.
      const res = (
        await env.IMAGES.input(stream(PNG))
          .transform({ width: 10, height: undefined, fit: null })
          .output({ quality: 85, format: "image/webp" })
      ).response();
      const bytes = new Uint8Array(await res.arrayBuffer());
      return Response.json({
        type: res.headers.get("content-type"),
        info: await env.IMAGES.info(stream(bytes)),
      });
    }
    if (pathname === "/rotate-png") {
      const r = await env.IMAGES.input(stream(PNG))
        .transform({ rotate: 90 })
        .output({ format: "image/png" });
      return Response.json(await env.IMAGES.info(r.image()));
    }
    if (pathname === "/not-image")
      return Response.json(
        await caught(
          env.IMAGES.input(stream(new TextEncoder().encode("<p>no</p>"))).output({
            format: "image/webp",
          }),
        ),
      );
    return new Response("not found", { status: 404 });
  },
};
