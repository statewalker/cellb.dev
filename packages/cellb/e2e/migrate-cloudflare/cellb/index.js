// The same application on cellb, unwrapped: cellb copies each object from the Worker above.
import { app } from "../counter.js";

export { Counter } from "../counter.js";

export default {
  fetch: (req, env) => app(req, env),
};
