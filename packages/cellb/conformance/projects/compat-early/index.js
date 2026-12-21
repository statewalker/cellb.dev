import { handle } from "./shared.js";

export { Alarmed } from "./shared.js";

export default { fetch: (request, env) => handle(request, env) };
