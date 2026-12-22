// workerd's legacy module registry names modules by kj::Path (jsg/modules.c++): what it makes of
// a specifier, here and as source for code that resolves specifiers only known when it runs.

/**
 * kj::Path's `eval` of `spec` from the directory `base` (its parts): the path's parts joined by
 * `/` (`.` for none), or `undefined` where kj refuses (`..` out of the root, a NUL). As source
 * too (`KJ_PATH_SOURCE`), for specifiers only known when the code runs.
 */
export function kjPath(base: readonly string[], spec: string): string | undefined {
  const parts = spec.startsWith("/") ? [] : [...base];
  for (const part of spec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part.includes("\0")) return undefined;
    else parts.push(part);
  }
  return parts.join("/") || ".";
}

export const KJ_PATH_SOURCE = `(base, spec) => {
  const parts = spec.startsWith("/") ? [] : [...base];
  for (const part of spec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part.includes("\\0")) return undefined;
    else parts.push(part);
  }
  return parts.join("/") || ".";
}`;
