---
"@statewalker/cellb": patch
---

Browser fragment host: the shards hold one fragment set for the origin (statewalker/cellb.dev#246). A fragment added in one tab only was served only by the shards that tab ran: requests that reached another tab's shard answered 404 or 503, and a tab that opened took over shards before its app added anything. The tabs now share their fragment sets over a BroadcastChannel. `add` returns once every open tab's shards have loaded the fragment, a newly opened tab learns the set before it starts a shard, and a fragment leaves the shards when no open tab has it enabled. A tab that reloads, navigates away or crashes is noticed through its presence lock, and when a fragment is re-added with new code or configuration, the newest copy replaces the old one in every shard.
