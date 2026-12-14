// The classic script the router inserts into a root project's pages (`root.pageScript`):
// installs the page's WebSocket at once, before the page's own scripts.
import { installFromCurrentScript } from "./ws/page-websocket.js";

installFromCurrentScript();
