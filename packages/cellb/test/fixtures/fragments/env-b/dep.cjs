// A CommonJS dependency, as npm packages are: it require()s process.
const p = require("process");
module.exports = { label: () => p.env.LABEL ?? null, emitter: typeof p.on };
