/// <reference lib="webworker" />
// bucket-029's runner in a worker under /labs/, so that it and the workers it starts are cross-origin
// isolated (see labs/bucket-029.html).
import "../bucket-029/bucket-029-worker.ts";
