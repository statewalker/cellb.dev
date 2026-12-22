// connect() to an address the internet service refuses (loopback and private, so no connection
// is made), by port: to port 80 or 443, written in the address or given as `{ hostname, port }`,
// workerd's error adds a hint to use fetch() (statewalker/cellb.dev#586). A port is read as an
// URL's, so `080` is port 80.
import { connect } from "cloudflare:sockets";

const describe = (e) => ({ name: e?.name, message: e?.message });

async function refused(address) {
  const s = connect(address);
  const out = {};
  try {
    await s.opened;
    out.opened = "ok";
  } catch (e) {
    out.opened = describe(e);
  }
  try {
    await s.closed;
    out.closed = "ok";
  } catch (e) {
    out.closed = describe(e);
  }
  try {
    await s.writable.getWriter().write(new Uint8Array([1]));
    out.write = "ok";
  } catch (e) {
    out.write = describe(e);
  }
  return out;
}

const addresses = [
  "127.0.0.1:80",
  "127.0.0.1:443",
  "127.0.0.1:8080",
  "10.0.0.1:080",
  "[::1]:443",
  "localhost:80",
  { hostname: "127.0.0.1", port: 80 },
  { hostname: "127.0.0.1", port: 443 },
  { hostname: "127.0.0.1", port: 8443 },
];

export default {
  async fetch() {
    const out = {};
    for (const address of addresses)
      out[typeof address === "string" ? address : `${address.hostname} ${address.port}`] =
        await refused(address);
    return Response.json(out);
  },
};
