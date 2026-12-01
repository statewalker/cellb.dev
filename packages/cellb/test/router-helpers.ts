export {
  CellRouter,
  linkOverPort,
  remoteRuntime,
  serveHandlerOverPort,
  shardOf,
} from "../src/index.js";

import { idFromName, namespaceKey } from "../src/core/id.js";
import { defaultStorageFormat } from "../src/core/object-tables.js";
/** The id a runtime with the default script name ("worker") and format derives for `className`/`name`. */
export const idFromNameForTest = (className: string, name: string) =>
  idFromName(namespaceKey("worker", className, defaultStorageFormat()), name).toString();
