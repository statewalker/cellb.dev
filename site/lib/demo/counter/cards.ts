// The home page's live cards: one per Counter, with its stored count and buttons that send the
// Worker a request (tabs.ts). Every tab of the site shows the same counts as they change.
import { type CounterOp, joinCounterTabs } from "./tabs.ts";
import "./cards.css";

const ACTIONS: { op: CounterOp; text: string; label: string }[] = [
  { op: "decrement", text: "−", label: "Decrease" },
  { op: "increment", text: "+", label: "Increase" },
  { op: "reset", text: "Reset", label: "Reset" },
];

const PATHS: Record<CounterOp, string> = {
  get: "GET /",
  increment: "POST /increment",
  decrement: "POST /decrement",
  reset: "POST /reset",
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const { class: className, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

/** The cards for `names`; `invalidation` (the cell's) closes the tab's part in the demo. */
export function counterCards(names: string[], invalidation?: Promise<unknown>): HTMLElement {
  const tabs = joinCounterTabs();
  invalidation?.then(() => tabs.close());

  const role = el("p", { class: "cc-role" }, "Starting the Worker…");
  role.setAttribute("aria-live", "polite");
  role.dataset.counterRole = "";
  const log = el("ol", { class: "cc-log", reversed: true });
  log.setAttribute("aria-label", "Requests, newest first");
  const values = new Map<string, HTMLElement>();

  const cards = names.map((name) => {
    const value = el("output", { class: "cc-value" }, "…");
    value.dataset.counter = name;
    value.setAttribute("aria-live", "polite");
    value.setAttribute("aria-label", `${name} count`);
    values.set(name, value);
    const buttons = ACTIONS.map(({ op, text, label }) => {
      const b = el("button", { type: "button", class: `cc-button cc-${op}` }, text);
      b.setAttribute("aria-label", `${label} ${name}`);
      b.dataset.op = op;
      b.dataset.name = name;
      b.addEventListener("click", () => {
        tabs
          .send(name, op)
          .catch((err) => line(`${PATHS[op]}?name=${name} failed: ${err?.message ?? err}`));
      });
      return b;
    });
    return el(
      "section",
      { class: "cc-card" },
      el("h3", { class: "cc-name" }, el("code", {}, `getByName("${name}")`)),
      value,
      el("div", { class: "cc-buttons" }, ...buttons),
    );
  });

  const line = (text: string, from?: string) => {
    log.prepend(el("li", {}, el("code", {}, text), from ? ` ${from}` : ""));
    while (log.children.length > 6) log.lastElementChild?.remove();
  };

  tabs.onCount(({ name, n, op, mine }) => {
    const value = values.get(name);
    if (value && value.textContent !== String(n)) {
      value.textContent = String(n);
      value.animate?.([{ color: "var(--cb-accent-2)" }, { color: "inherit" }], { duration: 600 });
    }
    if (op !== "get") line(`${PATHS[op]}?name=${name} → ${n}`, mine ? "" : "(another tab)");
  });
  tabs.onRole((runs) => {
    role.textContent = runs
      ? "This tab runs the Worker. Other tabs of this site send it their requests."
      : "Another tab of this site runs the Worker; this tab sends it requests.";
  });
  // Each card starts from the stored count.
  Promise.all(names.map((name) => tabs.send(name, "get"))).then(
    () => {
      if (role.textContent?.startsWith("Starting"))
        role.textContent = "Another tab of this site runs the Worker; this tab sends it requests.";
      root.dataset.ready = "";
    },
    (err) => {
      role.textContent = `The Worker did not start: ${err?.message ?? err}`;
    },
  );

  const root = el("div", { class: "cc" }, el("div", { class: "cc-cards" }, ...cards), role, log);
  root.dataset.counterDemo = "";
  return root;
}
