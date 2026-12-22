// The type of a body's Blob (`.blob()`): with blob_standard_mime_type (on from 2024-06-03) the
// Fetch standard's MIME type of its Content-Type, serialized (type and subtype and parameter
// names lower-cased, parameter values kept), "" when none parses; without it, the header as it is
// (workerd's Body::blob, statewalker/cellb.dev#591). The Blob constructor lower-cases either way.
const TYPES = [
  "TEXT/Plain; Charset=UTF-8",
  'text/plain; charset="utf-8"',
  "invalid",
  "a/b;c",
  "text/plain;a=B;A=c",
  "*/*",
  "text/html, text/plain",
  ' Text/HTML ; Charset="X" ',
  'text/plain;charset="a\\"b"',
  "text/html;charset=gbk, text/html",
  'text/plain;x=""',
  'a/b;c="d',
  "a/b;=c;d=e",
  'Application/JSON;Charset="utf-8";Foo=Bar',
  // workerd's own: `\` is a token character, `boundary` follows a space, a value is read as UTF-8
  "a/b;c=d\\e",
  "multipart/form-data;BOUNDARY=abc",
  'a/b;c="esc\\',
  "a/b; c= d ;e=f",
  "text/html;charset=gbk;a=b, TEXT/HTML;x=y",
  "a/b;c=\u00ff",
  "a\u00e9/b",
  "a/b;c=d\x7f",
];

export default {
  async fetch() {
    const response = await Promise.all(
      TYPES.map(async (type) => (await new Response("x", { headers: { "content-type": type } }).blob()).type),
    );
    const request = await Promise.all(
      TYPES.map(
        async (type) =>
          (await new Request("http://x/", { method: "POST", body: "x", headers: { "content-type": type } }).blob())
            .type,
      ),
    );
    const blob = await new Response("x").blob();
    return Response.json({
      response,
      request,
      text: blob.type,
      none: (await new Request("http://x/", { method: "POST", body: new Uint8Array([1]) }).blob()).type,
      constructed: TYPES.map((type) => new Blob([], { type }).type),
      sliced: blob.slice(0, 1).type,
      slicedAs: blob.slice(0, 1, "A/B").type,
      isBlob: blob instanceof Blob && blob.constructor === Blob,
      size: blob.size,
      bytes: await blob.text(),
    });
  },
};
