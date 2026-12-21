import { DurableObject } from "cloudflare:workers";

// deleteAll() and the alarm: workerd's delete_all_deletes_alarm (on from 2026-02-24).
export class Alarmed extends DurableObject {
  async fetch() {
    await this.ctx.storage.setAlarm(Date.now() + 3_600_000);
    await this.ctx.storage.put("k", 1);
    await this.ctx.storage.deleteAll();
    return Response.json({
      alarmKept: (await this.ctx.storage.getAlarm()) !== null,
      k: (await this.ctx.storage.get("k")) ?? null,
    });
  }
  async alarm() {}
}

// workerd's navigator: global_navigator (2022-03-21), enable_navigator_language (2025-05-19).
function describeNavigator() {
  if (typeof navigator === "undefined")
    return { navigator: "undefined", Navigator: typeof Navigator };
  let assigned;
  try {
    navigator.userAgent = "x";
    assigned = navigator.userAgent;
  } catch (e) {
    assigned = e.name;
  }
  return {
    navigator: navigator.constructor.name,
    keys: Object.keys(navigator),
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    platform: navigator.platform,
    language: navigator.language ?? null,
    languages: navigator.languages ?? null,
    sendBeacon: typeof navigator.sendBeacon,
    instance: navigator instanceof Navigator,
    assigned,
  };
}

// The same navigator through the global object (a site substitutes the bare names alone).
function describeGlobal() {
  const own = typeof navigator === "undefined" ? undefined : navigator;
  return {
    navigator: typeof globalThis.navigator === "undefined" ? "undefined" : globalThis.navigator === own,
    Navigator: typeof globalThis.Navigator === "undefined" ? "undefined" : globalThis.Navigator === Navigator,
  };
}

// WebSocketPair's ends: websocket_standard_binary_type (2026-03-17) starts them as "blob".
function describePair() {
  const pair = new WebSocketPair();
  return { binaryType: [pair[0].binaryType, pair[1].binaryType] };
}

export function handle(request, env, more) {
  const { pathname } = new URL(request.url);
  if (pathname === "/navigator") return Response.json(describeNavigator());
  if (pathname === "/global") return Response.json(describeGlobal());
  if (pathname === "/pair") return Response.json(describePair());
  if (pathname === "/alarm") return env.ALARMED.get(env.ALARMED.idFromName("a")).fetch(request);
  if (more && pathname in more) return more[pathname]();
  return new Response("not found", { status: 404 });
}
