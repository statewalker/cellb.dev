// The "Run it in this tab" panel of a generated conformance page. Its runner,
// examples/run-worker.ts, loads the built project (/built/<project>/) with loadProject, runs the
// scenario on CellB, and the answers are aligned and compared as the old example pages did.
import {
  alignBrowserDifferences,
  alignDocumentedDifferences,
  type Exchange,
} from "../../packages/cellb/conformance/scenarios.ts";
import "./conformance-run.css";

interface ExampleData {
  name: string;
  project: string;
  judge: "celld" | "workerd";
  steps: string[];
  recorded: { transcript: Exchange[]; logs?: string[] };
}
type RunMessage =
  | { type: "request"; label: string }
  | { type: "done"; transcript: unknown[]; logs?: string[]; unsupported: string[] }
  | { type: "error"; error: string };

const canonical = (v: unknown): string =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );

/** workerd serve's ETag of an asset: `"<hash of its path>-<size>-<mtime in ns>"`, in hex. */
const WORKERD_ASSET_ETAG = /^(W\/)?"[0-9a-f]+-[0-9a-f]+-[0-9a-f]+"$/;

/**
 * Documented difference, not hidden (packages/cellb/docs/services/static-assets.md, "Where CellB
 * differs from workerd serve"): a `cellb build` folder loaded over HTTP, as these pages load it,
 * has no modification times, so CellB's ETag of its files is the SHA-256 of the bytes (`<etag>`
 * once normalized) where workerd serve's has the file's time. Only that pair is aligned, for the
 * comparison: the panel shows CellB's ETag as it is.
 */
function alignBuiltFolderEtags(ours: Exchange[], theirs: Exchange[]): Exchange[] {
  return ours.map((e, i) => {
    const want = theirs[i]?.headers?.etag;
    if (e.headers?.etag !== "<etag>" || !want || !WORKERD_ASSET_ETAG.test(want)) return e;
    return { ...e, headers: { ...e.headers, etag: want } };
  });
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

function describe(x: Exchange | undefined): string {
  if (!x) return "(no answer)";
  if (x.messages)
    return x.messages.map((m) => (typeof m === "string" ? m : JSON.stringify(m))).join("\n");
  const head = [x.status, x.contentType].filter((v) => v != null).join(" · ");
  const headers = x.headers
    ? Object.entries(x.headers)
        .filter(([, v]) => v != null)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n")
    : "";
  const body =
    x.body === "" || x.body === undefined
      ? ""
      : typeof x.body === "string"
        ? x.body
        : JSON.stringify(x.body, null, 2);
  return [head, headers, body].filter(Boolean).join("\n");
}

/** One request's answers; `same` is undefined before a run (CellB's column then says so). */
function row(title: string, judge: string, theirs: string, ours: string, same?: boolean) {
  const r = el("div", "cr-row");
  const head = el("div", "cr-row-head");
  head.append(el("code", "cr-row-title", title));
  if (same !== undefined)
    head.append(
      el(
        "span",
        `cr-badge ${same ? "cr-same" : "cr-differs"}`,
        same ? `same as ${judge}` : `differs from ${judge}`,
      ),
    );
  const grid = el("div", "cr-grid");
  for (const [label, text] of [
    [`${judge}, recorded`, theirs],
    ["CellB, in this tab", ours],
  ]) {
    const cell = el("div", "cr-cell");
    const pre = el("pre", "cr-pre", text);
    // A long exchange scrolls in its box: the keyboard reaches and scrolls it (WCAG 2.1.1).
    pre.tabIndex = 0;
    cell.append(el("p", "cr-label", label), pre);
    grid.append(cell);
  }
  r.append(head, grid);
  return r;
}

export function runPanel(e: ExampleData): HTMLElement {
  const root = el("div", "cr-panel");
  root.dataset.run = e.name;
  const bar = el("div", "cr-bar");
  const button = el("button", "cr-button", "Run");
  button.type = "button";
  bar.append(
    el(
      "span",
      "cr-bar-title",
      `${e.steps.length} request${e.steps.length === 1 ? "" : "s"} from the scenario`,
    ),
    button,
  );
  const steps = el("ol", "cr-steps");
  for (const s of e.steps) steps.append(el("li", "", s));
  const status = el("p", "cr-status");
  status.dataset.runStatus = "";
  const results = el("div", "cr-results");
  // Before a run, the recorded answers, which the page is about, are shown already.
  const pending = "press Run";
  const recordedRows = () => [
    ...e.recorded.transcript.map((x) => row(x.request, e.judge, describe(x), pending)),
    ...(e.recorded.logs
      ? [row("console output (sorted)", e.judge, e.recorded.logs.join("\n"), pending)]
      : []),
  ];
  results.append(...recordedRows());
  root.append(bar, steps, status, results);

  let worker: Worker | undefined;
  button.addEventListener("click", async () => {
    button.disabled = true;
    root.dataset.state = "running";
    results.replaceChildren();
    worker?.terminate();
    const started = performance.now();
    try {
      status.textContent = "loading the project…";
      const w = new Worker(new URL("./examples/run-worker.ts", import.meta.url), {
        type: "module",
      });
      worker = w;
      status.textContent = "starting CellB…";
      const done = await new Promise<Extract<RunMessage, { type: "done" }>>((resolve, reject) => {
        w.onerror = (ev) => reject(new Error(ev.message || "the worker failed to start"));
        w.onmessage = (m: MessageEvent<RunMessage>) => {
          if (m.data.type === "request") status.textContent = `running: ${m.data.label}`;
          else if (m.data.type === "error") reject(new Error(m.data.error));
          else resolve(m.data);
        };
        w.postMessage({
          scenario: e.name,
          url: new URL(`/built/${e.project}/`, location.href).href,
        });
      });
      const recorded = e.recorded.transcript;
      const ours = alignBrowserDifferences(
        alignDocumentedDifferences(done.transcript as Exchange[], recorded),
        recorded,
      );
      const compared = alignBuiltFolderEtags(ours, recorded);
      let same = 0;
      recorded.forEach((theirs, i) => {
        const match = canonical(compared[i]) === canonical(theirs);
        if (match) same++;
        results.append(row(theirs.request, e.judge, describe(theirs), describe(ours[i]), match));
      });
      let total = recorded.length;
      if (e.recorded.logs) {
        total++;
        const match = canonical(done.logs ?? []) === canonical(e.recorded.logs);
        if (match) same++;
        results.append(
          row(
            "console output (sorted)",
            e.judge,
            e.recorded.logs.join("\n"),
            (done.logs ?? []).join("\n"),
            match,
          ),
        );
      }
      const secs = ((performance.now() - started) / 1000).toFixed(1);
      status.textContent = `${same} of ${total} answers the same as ${e.judge}'s, in ${secs} s.${done.unsupported.length ? ` Not run by CellB: ${done.unsupported.join(", ")}.` : ""}`;
      root.dataset.state = same === total ? "same" : "differs";
      root.dataset.same = String(same);
      root.dataset.total = String(total);
    } catch (err) {
      status.textContent = `The run failed: ${(err as Error).message}`;
      root.dataset.state = "failed";
    } finally {
      worker?.terminate();
      worker = undefined;
      button.disabled = false;
    }
  });
  return root;
}
