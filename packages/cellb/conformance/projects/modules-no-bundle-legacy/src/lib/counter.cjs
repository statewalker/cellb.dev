// A CommonJS module (`.cjs`), which an ES module imports.
let count = 0;
module.exports = { next: () => ++count, kind: typeof require };
