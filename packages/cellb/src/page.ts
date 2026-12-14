// The page side of a root project's sockets: what the router's `root.pageScript` runs on each
// page it serves (`dist/page-websocket.global.js`, a classic script built from this entry), for
// pages that would rather install it themselves.
export {
  installPageWebSocket,
  type PageWebSocketOptions,
} from "./ws/page-websocket.js";
