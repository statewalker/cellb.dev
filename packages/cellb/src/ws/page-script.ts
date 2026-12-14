// The contract between the router, which inserts the page script into a root project's pages
// (`installProjectRouter`'s `root.pageScript`), and the script, which reads its options from its
// own tag (`installFromCurrentScript`): defined here only, imported by both.

/** The tag's attribute holding the router's `passthrough` path prefixes, as a JSON array. */
export const PASSTHROUGH_ATTRIBUTE = "data-passthrough";

const escapeAttribute = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The `<script>` tag of the page script at `src`, with the router's passthrough paths. */
export function pageScriptTag(src: string, passthrough: string[], nonce?: string): string {
  const options = escapeAttribute(JSON.stringify(passthrough));
  const nonced = nonce ? ` nonce="${escapeAttribute(nonce)}"` : "";
  return `<script src="${escapeAttribute(src)}" ${PASSTHROUGH_ATTRIBUTE}="${options}"${nonced}></script>`;
}

/** The page script's options from its tag's attribute value (none, or not JSON: no paths). */
export function pageScriptOptions(attribute: string | null | undefined): { passthrough: string[] } {
  try {
    const value: unknown = JSON.parse(attribute ?? "[]");
    return {
      passthrough: Array.isArray(value)
        ? value.filter((p): p is string => typeof p === "string")
        : [],
    };
  } catch {
    return { passthrough: [] };
  }
}
