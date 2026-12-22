/**
 * The lines workerd writes for a Worker's console, told apart from workerd's own messages, as
 * the recorders keep them in a scenario's `logs` (record-workerd-serve.ts, record-workerd.ts;
 * statewalker/cellb.dev#537).
 *
 * As text (`workerd serve`), workerd writes `console.log`, `info` and `debug` on stdout and
 * `console.warn` and `error` on stderr, each call in one write (worker.c++'s handleLog and
 * writeConsoleLine), and the warnings it gives about a Worker's code (`logWarning`, which it also
 * sends the Worker's DevTools console and adds to its trace's logs) on stderr the same way. Its
 * own messages go to stderr too: KJ's log, `<file>:<line>: <severity>: <text>` in one write, the
 * text over several lines when it holds an error's message of several, and the command line's
 * (`Listening on …`, `service <name>: …`), each message and its newline in two writes. So stderr
 * read one write at a time (a pipe in packet mode) tells where each message ends, and a message's
 * first line whose it is.
 *
 * As structured logs (Miniflare's `structuredWorkerdLogs`), every console call is a JSON line on
 * stdout, `{"timestamp", "level", "message"}`, and so is each of KJ's messages, with its `source`;
 * the warnings about a Worker's code stay on stderr as text, where the command line's messages
 * are JSON lines.
 */

/** The first line of one of workerd's own messages: KJ's log, or the command line's. */
const OWN = [
  // KJ's log line: an underscore per context level, the source location, the severity.
  /^_*[^\s:]+:\d+: (?:info|warning|error|fatal|debug): /,
  /^service [^\s:]+: /,
  /^Listening on /,
];

/** Whether a message workerd wrote on stderr is its own (not the Worker's console). */
export function isWorkerdMessage(message: string): boolean {
  return OWN.some((re) => re.test(message));
}

/**
 * The messages of writes read one at a time (a pipe in packet mode, whose pages hold `page`
 * bytes): a message ends with its newline, and a write the pipe split into pages goes on in the
 * next read.
 */
export function messagesOfWrites(writes: Uint8Array[], page: number): string[] {
  const messages: string[] = [];
  let pending: Uint8Array[] = [];
  for (const write of writes) {
    pending.push(write);
    if (write.length < page && write[write.length - 1] === 0x0a) {
      messages.push(Buffer.concat(pending).toString());
      pending = [];
    }
  }
  if (pending.length) messages.push(Buffer.concat(pending).toString());
  return messages;
}

/** The messages of the Worker's console among those workerd wrote on stderr. */
export function workerConsole(messages: string[]): string[] {
  return messages.filter((m) => !isWorkerdMessage(m));
}

/** A line of workerd's structured logs, as JSON (undefined: not one). */
function logEntry(line: string): { message?: unknown; source?: unknown } | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    const entry = JSON.parse(line);
    return entry && typeof entry === "object" && "level" in entry ? entry : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Worker's console in workerd's structured logs: the messages of stdout's entries without a
 * `source` (KJ's own have theirs), and stderr's text (workerd's warnings about the Worker's code,
 * where the command line's messages are entries).
 */
export function workerConsoleOfStructured(stdout: string, stderr: string): string[] {
  const lines = (text: string) => text.split("\n").filter((line) => line !== "");
  return [
    ...lines(stdout).flatMap((line) => {
      const entry = logEntry(line);
      if (!entry) return [line];
      return entry.source === undefined ? [String(entry.message)] : [];
    }),
    ...lines(stderr).filter((line) => !logEntry(line)),
  ];
}
