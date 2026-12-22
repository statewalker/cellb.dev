// workerd's timers and `scheduler` are properties of the global object: `globalThis.setTimeout`
// and `self.setTimeout` are `setTimeout` (statewalker/cellb.dev#582).
export default {
  fetch() {
    return Response.json({
      setTimeout: [globalThis.setTimeout === setTimeout, self.setTimeout === setTimeout],
      setInterval: [globalThis.setInterval === setInterval, self.setInterval === setInterval],
      clearTimeout: [globalThis.clearTimeout === clearTimeout, self.clearTimeout === clearTimeout],
      clearInterval: [
        globalThis.clearInterval === clearInterval,
        self.clearInterval === clearInterval,
      ],
      scheduler: [globalThis.scheduler === scheduler, self.scheduler === scheduler],
    });
  },
};
