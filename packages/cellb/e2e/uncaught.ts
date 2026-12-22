import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The text a CellB runtime in this process answers, with what it logged for that request.
 *
 * A Worker that lets an error go uncaught (celld's examples let the stub's "owned by another
 * node" or "ownership record lost" refusal through) gets workerd serve's bare 500 "Internal
 * Server Error", the error only in the log (this process's stderr). The tests that wait for a
 * hand-over, or check why a cell was refused, read the error from there: each request's own log
 * lines, told apart by its async context, so concurrent tests do not see each other's errors.
 */
export async function textWithLog(answer: () => Promise<Response>): Promise<string> {
  install();
  const log: string[] = [];
  const text = await requests.run(log, async () => (await answer()).text());
  return log.length ? `${text}\n${log.join("")}` : text;
}

const requests = new AsyncLocalStorage<string[]>();
let installed = false;
function install() {
  if (installed) return;
  installed = true;
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    requests.getStore()?.push(String(chunk));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
}
