// A Blob's string parts: with blob_string_parts_usvstring (on from 2027-01-26) converted as
// USVString, a lone surrogate becoming U+FFFD (EF BF BD); without it kept as WTF-8 (ED A0 80)
// (statewalker/cellb.dev#591). A Blob's size is the same either way.
const bytes = async (blob) => [...new Uint8Array(await blob.arrayBuffer())];

export default {
  async fetch() {
    return Response.json({
      lone: await bytes(new Blob(["\ud800"])),
      loneLow: await bytes(new Blob(["a\udc00b"])),
      pair: await bytes(new Blob(["\ud83d\ude00"])),
      nested: await bytes(new Blob([new Blob(["\ud800"]), "\udfff"])),
      file: await bytes(new File(["\ud800"], "f.txt")),
      size: new Blob(["\ud800"]).size,
      text: [...(await new Blob(["\ud800"]).text())].map((c) => c.charCodeAt(0)),
    });
  },
};
