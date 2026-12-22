// A connect() socket's `protocol` (udp_ingress, on from 2026-12-16): workerd's Socket gives it
// on its prototype ("tcp"), the `protocol` option ignored without udp_egress. The address is one
// the internet service refuses (loopback), so no connection is made.
import { connect } from "cloudflare:sockets";

const describe = (e) => ({ name: e?.name, message: e?.message });

export default {
  async fetch() {
    const out = {};
    const s = connect("127.0.0.1:1");
    out.protocol = s.protocol;
    out.has = "protocol" in s;
    out.own = Object.keys(s);
    out.proto = Object.getOwnPropertyNames(Object.getPrototypeOf(s)).sort();
    out.ctor = s.constructor?.name;
    out.secureTransport = s.secureTransport;
    out.upgraded = s.upgraded;
    try {
      await s.opened;
      out.opened = "ok";
    } catch (e) {
      out.opened = describe(e);
    }
    for (const protocol of ["udp", "tcp", "sctp"]) {
      try {
        out[protocol] = connect("127.0.0.1:1", { protocol }).protocol ?? null;
      } catch (e) {
        out[protocol] = describe(e);
      }
    }
    return Response.json(out);
  },
};
