// workerd's global `URLPattern`, the standard one (`urlpattern_standard`): CellB gives the host's
// where it has one, else (Node.js 22) a polyfill of its own (statewalker/cellb.dev#584).
const refusal = (f) => {
  try {
    f();
    return "accepted";
  } catch (e) {
    return e.name;
  }
};

export default {
  fetch() {
    const pattern = new URLPattern({ pathname: "/books/:id" });
    const match = pattern.exec("https://example.com/books/123");
    return Response.json({
      type: typeof URLPattern,
      viaGlobal: globalThis.URLPattern === URLPattern && self.URLPattern === URLPattern,
      name: URLPattern.name,
      members: Object.getOwnPropertyNames(URLPattern.prototype).sort(),
      groups: match?.pathname.groups,
      input: match?.pathname.input,
      test: pattern.test({ pathname: "/books/1" }),
      miss: pattern.test("https://example.com/authors/1"),
      pathname: pattern.pathname,
      hasRegExpGroups: pattern.hasRegExpGroups,
      wildcard: new URLPattern("https://example.com/:path*").exec("https://example.com/a/b")
        ?.pathname.groups,
      ignoreCase: new URLPattern({ pathname: "/A" }, { ignoreCase: true }).test({ pathname: "/a" }),
      refused: refusal(() => new URLPattern({ pathname: "/a/:" })),
    });
  },
};
