// statewalker/cellb.dev#591: a body's Blob (`blob()`) has the type workerd's Body::blob gives it
// with blob_standard_mime_type: `MimeType::extract(contentType).toString()`. The cases are
// workerd's own (src/workerd/util/mimetype/parse-test.rs, mimetype-test.c++'s web platform tests).

import { describe, expect, it } from "vitest";
import { standardBlobType } from "../src/ws/blob-type.js";
import { utf8Bytes } from "../src/ws/fetch-text.js";
import { WorkersRequest, WorkersResponse } from "../src/ws/workers-fetch.js";

describe("standardBlobType (statewalker/cellb.dev#591)", () => {
  it("serializes a MIME type as workerd's MimeType does", () => {
    const cases: [string | null, string][] = [
      [null, ""],
      ["", ""],
      ["text/plain", "text/plain"],
      [" \r\n\tTEXT/Plain \t", "text/plain"],
      ["text/plain ; a=b", "text/plain;a=b"],
      ["TEXT/Plain; Charset=UTF-8", "text/plain;charset=UTF-8"],
      ["*/*", ""],
      ["a/b;c=d;e=f", "a/b;c=d;e=f"],
      ["a/b;C=D;c=e", "a/b;c=D"],
      ["a/b; c = d", "a/b"],
      ["a/b; c= d ;e=f", 'a/b;c=" d";e=f'],
      ["a/b;;c;d=e", "a/b;d=e"],
      ["a/b;c=", "a/b"],
      ["a/b;c=;d=e", "a/b;d=e"],
      ["a/b;c d=e;f=g", "a/b;f=g"],
      ["a/b;=e;f=g", "a/b;f=g"],
      ["a/b;c=d\x01;e=f", "a/b;e=f"],
      ["a/b;c=d e", 'a/b;c="d e"'],
      ['a/b;c="d;e";f=g', 'a/b;c="d;e";f=g'],
      ['a/b;c=""', 'a/b;c=""'],
      // an escape at the end keeps its `\`, a token character to workerd: written unquoted
      ['a/b;c="esc\\', "a/b;c=esc\\"],
      ['a/b;c="d" junk', "a/b;c=d"],
      ['a/b;c="\\\x01";e=f', "a/b;e=f"],
      ['text/plain;charset="a\\"b"', 'text/plain;charset="a\\"b"'],
      // workerd's quirks: `\` is a token character, a value takes no 0xFF byte, `boundary` after a
      // space; the bytes, as the host holds them, give their text as jsg reads them
      ["a/b;c=d\\e", "a/b;c=d\\e"],
      ["a\\b/c", "a\\b/c"],
      ["a/b;c=\xff;d=e", "a/b;d=e"],
      ["a/b;c=\xfe", 'a/b;c="\ufffd"'],
      [utf8Bytes("a/b;c=\xff"), 'a/b;c="\xff"'],
      [utf8Bytes("a/b;c=\u6771\u4eac"), 'a/b;c="\u6771\u4eac"'],
      ["a\xe9/b", ""],
      ["a/b;c=d\x7f", "a/b"],
      ["multipart/form-data;boundary=abc", "multipart/form-data; boundary=abc"],
      ["multipart/form-data;BOUNDARY=abc", "multipart/form-data; boundary=abc"],
    ];
    for (const [input, type] of cases)
      expect([input, standardBlobType(input)]).toEqual([input, type]);
  });

  it("extracts a header's MIME type as the Fetch standard does", () => {
    const cases: [string, string][] = [
      ["text/html;charset=utf-8", "text/html;charset=utf-8"],
      ["bogus", ""],
      ["text/html, bogus", "text/html"],
      ["text/html, */*", "text/html"],
      ["text/plain, text/html", "text/html"],
      ["text/html,", "text/html"],
      ["text/html;charset=gbk, text/html", "text/html;charset=gbk"],
      ["text/html;charset=gbk;a=b, TEXT/HTML;x=y", "text/html;x=y;charset=gbk"],
      ["text/html;charset=gbk, text/plain, text/html", "text/html"],
      ["text/html;charset=gbk, bogus, */*, text/html", "text/html;charset=gbk"],
      ["text/html;charset=gbk, text/html;charset=latin1", "text/html;charset=latin1"],
      ["text/html;charset=gbk, text/html, text/html, bogus", "text/html;charset=gbk"],
      ['text/html;charset="g\\bk", text/html;charset=\x01', "text/html;charset=gbk"],
      ["text/html;Charset=a;charset=b, text/html", "text/html;charset=a"],
      ['a/b;c="x,y",d/e', "d/e"],
      ['a/b;c="x,y"', 'a/b;c="x,y"'],
      ["text/plain;charset=gbk, text/html", "text/html"],
      ["text/html;charset=gbk, x/x, text/html;x=y", "text/html;x=y"],
      ["text/html, cannot parse", "text/html"],
      ["text/html, ", "text/html"],
      ['text/html;a=\\"not-quoted\\,, foo/bar', "foo/bar"],
      [", text/plain", "text/plain"],
      ["text/plain;charset=gbk, text/html;charset=windows-1254", "text/html;charset=windows-1254"],
      ["text/plain;charset=gbk;x=foo, text/plain", "text/plain;charset=gbk"],
      ["*/*, text/html", "text/html"],
      ["text/plain, */*;charset=gbk", "text/plain"],
      ['text/html;", ", text/plain', "text/plain"],
      ['text/html;charset=gbk, text/html;x=",text/plain', 'text/html;x=",text/plain";charset=gbk'],
      ['text/html;x=", text/plain', 'text/html;x=", text/plain"'],
      ['text/html;", text/plain', "text/html"],
      ['text/html;", \\", text/plain', "text/html"],
      ['text/html;", \\", text/plain, ";charset=GBK', "text/html;charset=GBK"],
    ];
    for (const [input, type] of cases)
      expect([input, standardBlobType(input)]).toEqual([input, type]);
  });

  it("gives a body's Blob that type, a property of its own only where the host's differs", async () => {
    const blob = await new WorkersResponse("x").blob();
    expect(blob.type).toBe("text/plain;charset=UTF-8");
    expect(Object.getPrototypeOf(blob)).toBe(Blob.prototype);
    expect(Object.keys(blob)).toEqual([]);
    expect(await blob.text()).toBe("x");
    const plain = await new WorkersResponse("x", { headers: { "content-type": "A/B" } }).blob();
    expect(plain.type).toBe("a/b");
    expect(Object.getOwnPropertyNames(plain)).toEqual([]);
    const request = new WorkersRequest("http://x/", {
      method: "POST",
      body: "x",
      headers: { "content-type": "Text/Plain;Charset=X" },
    });
    expect((await request.blob()).type).toBe("text/plain;charset=X");
  });
});
