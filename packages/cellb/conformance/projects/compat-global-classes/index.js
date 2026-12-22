// Which of workerd's flagged classes are globals (statewalker/cellb.dev#585): each read by its
// bare name, through `globalThis` and through `self`. MessageChannel and MessagePort come with
// expose_global_message_channel; the Performance classes with enable_global_performance_classes
// or enable_nodejs_perf_hooks_module; EventCounts never.
const seen = () => ({
  MessageChannel: [typeof MessageChannel, typeof globalThis.MessageChannel, typeof self.MessageChannel],
  MessagePort: [typeof MessagePort, typeof globalThis.MessagePort, typeof self.MessagePort],
  Performance: [typeof Performance, typeof globalThis.Performance, typeof self.Performance],
  PerformanceEntry: [
    typeof PerformanceEntry,
    typeof globalThis.PerformanceEntry,
    typeof self.PerformanceEntry,
  ],
  PerformanceMark: [typeof PerformanceMark, typeof globalThis.PerformanceMark, typeof self.PerformanceMark],
  PerformanceMeasure: [
    typeof PerformanceMeasure,
    typeof globalThis.PerformanceMeasure,
    typeof self.PerformanceMeasure,
  ],
  PerformanceResourceTiming: [
    typeof PerformanceResourceTiming,
    typeof globalThis.PerformanceResourceTiming,
    typeof self.PerformanceResourceTiming,
  ],
  PerformanceObserver: [
    typeof PerformanceObserver,
    typeof globalThis.PerformanceObserver,
    typeof self.PerformanceObserver,
  ],
  PerformanceObserverEntryList: [
    typeof PerformanceObserverEntryList,
    typeof globalThis.PerformanceObserverEntryList,
    typeof self.PerformanceObserverEntryList,
  ],
  EventCounts: [typeof EventCounts, typeof globalThis.EventCounts, typeof self.EventCounts],
});

// What module code sees as it is first evaluated, and in a request.
const atLoad = seen();

export default {
  fetch() {
    const ports =
      typeof MessageChannel === "function"
        ? (() => {
            const { port1, port2 } = new MessageChannel();
            const isPort = typeof MessagePort === "function" && port1 instanceof MessagePort;
            port1.close();
            port2.close();
            return isPort;
          })()
        : "none";
    return Response.json({ atLoad, inRequest: seen(), ports });
  },
};
