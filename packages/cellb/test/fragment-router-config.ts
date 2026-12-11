// The tests' router's configuration (statewalker/cellb.dev#447): an ingress fragment, client code
// (test/fixtures/fragments/router/worker.js), with one service binding per fragment it routes to.
// Free of Node modules: the browser tests' page imports it too.

/** The router's fragment id. */
export const ROUTER = "router";

/** The router's configuration for fragments `ids`: one service binding each. */
export function routerConfig(ids: readonly string[]) {
  const services = ids.map((id, i) => ({ binding: `F${i}`, service: id }));
  return {
    name: ROUTER,
    main: "worker.js",
    compatibility_date: "2025-06-01",
    vars: {
      ROUTES: JSON.stringify(Object.fromEntries(services.map((s) => [s.service, s.binding]))),
    },
    services,
  };
}
