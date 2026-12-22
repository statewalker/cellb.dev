// workerd's global `Temporal`, by `temporal` (on from 2026-12-01; `no_temporal` turns it off),
// with `Date.prototype.toTemporalInstant` (statewalker/cellb.dev#584).
const present = typeof Temporal === "object";

export default {
  fetch() {
    return Response.json({
      type: typeof Temporal,
      viaGlobal: typeof globalThis.Temporal,
      viaSelf: typeof self.Temporal,
      tag: present ? Object.prototype.toString.call(Temporal) : "none",
      date: present ? Temporal.PlainDate.from("2026-12-17").add({ days: 20 }).toString() : "none",
      instant: present ? Temporal.Instant.from("2026-12-17T00:00:00Z").epochMilliseconds : "none",
      duration: present ? Temporal.Duration.from({ minutes: 90 }).total("hours") : "none",
      toTemporalInstant: typeof Date.prototype.toTemporalInstant,
    });
  },
};
