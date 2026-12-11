// statewalker/cellb.dev#438: a facet of a loaded class that arms an alarm. The loaded Worker's
// isolate keeps its alarm index apart: the host's `__cellb_alarms.sqlite` gets no row of it.
import { DurableObject } from "cloudflare:workers";

const CODE = `
import { DurableObject } from "cloudflare:workers";
export class Ticker extends DurableObject {
  async arm() {
    await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
    return true;
  }
  alarm() {}
}
`;

export class Holder extends DurableObject {
  arm() {
    const worker = this.env.LOADER.get("ticker-v1", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "w.js",
      modules: { "w.js": CODE },
    }));
    const cls = worker.getDurableObjectClass("Ticker");
    return this.ctx.facets.get("ticker", () => ({ class: cls })).arm();
  }
}

export default {
  async fetch(_request, env) {
    return Response.json(await env.HOLDER.getByName("h").arm());
  },
};
