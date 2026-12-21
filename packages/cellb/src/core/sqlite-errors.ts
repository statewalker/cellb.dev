/**
 * SQLite errors as workerd words them (util/sqlite.c++ `dbErrorMessage()`): SQLite's own
 * message, ` at offset <n>` where SQLite reports the byte offset of the error in the statement,
 * then the result code's name, and the extended code's when it names one:
 * `near ";": syntax error at offset 7: SQLITE_ERROR`,
 * `UNIQUE constraint failed: t.a: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)`.
 */

const PRIMARY = [
  "SQLITE_OK",
  "SQLITE_ERROR",
  "SQLITE_INTERNAL",
  "SQLITE_PERM",
  "SQLITE_ABORT",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_NOMEM",
  "SQLITE_READONLY",
  "SQLITE_INTERRUPT",
  "SQLITE_IOERR",
  "SQLITE_CORRUPT",
  "SQLITE_NOTFOUND",
  "SQLITE_FULL",
  "SQLITE_CANTOPEN",
  "SQLITE_PROTOCOL",
  "SQLITE_EMPTY",
  "SQLITE_SCHEMA",
  "SQLITE_TOOBIG",
  "SQLITE_CONSTRAINT",
  "SQLITE_MISMATCH",
  "SQLITE_MISUSE",
  "SQLITE_NOLFS",
  "SQLITE_AUTH",
  "SQLITE_FORMAT",
  "SQLITE_RANGE",
  "SQLITE_NOTADB",
  "SQLITE_NOTICE",
  "SQLITE_WARNING",
];

/** The extended codes workerd names (namedExtendedErrorCode()), by primary code. */
const EXTENDED: Record<number, string[]> = {
  0: ["", "OK_LOAD_PERMANENTLY"],
  1: ["", "ERROR_MISSING_COLLSEQ", "ERROR_RETRY", "ERROR_SNAPSHOT"],
  4: ["", "", "ABORT_ROLLBACK"],
  5: ["", "BUSY_RECOVERY", "BUSY_SNAPSHOT", "BUSY_TIMEOUT"],
  6: ["", "LOCKED_SHAREDCACHE", "LOCKED_VTAB"],
  8: [
    "",
    "READONLY_RECOVERY",
    "READONLY_CANTLOCK",
    "READONLY_ROLLBACK",
    "READONLY_DBMOVED",
    "READONLY_CANTINIT",
    "READONLY_DIRECTORY",
  ],
  10: [
    "",
    "READ",
    "SHORT_READ",
    "WRITE",
    "FSYNC",
    "DIR_FSYNC",
    "TRUNCATE",
    "FSTAT",
    "UNLOCK",
    "RDLOCK",
    "DELETE",
    "BLOCKED",
    "NOMEM",
    "ACCESS",
    "CHECKRESERVEDLOCK",
    "LOCK",
    "CLOSE",
    "DIR_CLOSE",
    "SHMOPEN",
    "SHMSIZE",
    "SHMLOCK",
    "SHMMAP",
    "SEEK",
    "DELETE_NOENT",
    "MMAP",
    "GETTEMPPATH",
    "CONVPATH",
    "VNODE",
    "AUTH",
    "BEGIN_ATOMIC",
    "COMMIT_ATOMIC",
    "ROLLBACK_ATOMIC",
    "DATA",
    "CORRUPTFS",
  ].map((n) => (n ? `IOERR_${n}` : "")),
  11: ["", "CORRUPT_VTAB", "CORRUPT_SEQUENCE", "CORRUPT_INDEX"],
  14: [
    "",
    "CANTOPEN_NOTEMPDIR",
    "CANTOPEN_ISDIR",
    "CANTOPEN_FULLPATH",
    "CANTOPEN_CONVPATH",
    "CANTOPEN_DIRTYWAL",
    "CANTOPEN_SYMLINK",
  ],
  19: [
    "",
    "CHECK",
    "COMMITHOOK",
    "FOREIGNKEY",
    "FUNCTION",
    "NOTNULL",
    "PRIMARYKEY",
    "TRIGGER",
    "UNIQUE",
    "VTAB",
    "ROWID",
    "PINNED",
    "DATATYPE",
  ].map((n) => (n ? `CONSTRAINT_${n}` : "")),
  23: ["", "AUTH_USER"],
  27: ["", "NOTICE_RECOVER_WAL", "NOTICE_RECOVER_ROLLBACK"],
  28: ["", "WARNING_AUTOINDEX"],
};

/** The SQLite result code of a driver's error: node:sqlite's `errcode`, SQLite WASM's `resultCode` or its message's. */
function resultCode(e: unknown): number | undefined {
  const o = e as { errcode?: unknown; resultCode?: unknown; message?: unknown } | undefined;
  for (const c of [o?.errcode, o?.resultCode]) if (typeof c === "number") return c;
  const m = /^SQLITE_\w+: sqlite3 result code (\d+): /.exec(String(o?.message ?? ""));
  return m ? Number(m[1]) : undefined;
}

/** SQLite's own message, without the prefix SQLite WASM adds to it. */
export const sqliteMessage = (e: unknown) =>
  String((e as Error)?.message ?? e).replace(/^SQLITE_\w+: sqlite3 result code \d+: /, "");

/**
 * The byte offset SQLite gives a syntax error (`sqlite3_error_offset()`): where the token it is
 * "near" starts. Drivers do not report it, so it is found again: the first such token of the
 * statement outside strings, quoted names and comments.
 */
function syntaxErrorOffset(message: string, sql: string): number | undefined {
  const near = /^near "([\s\S]*)": syntax error$/.exec(message);
  if (!near) return undefined;
  const token = near[1];
  for (let i = 0; i < sql.length; ) {
    const c = sql[i];
    if (sql.startsWith(token, i) && (i === 0 || !/\w/.test(sql[i - 1]) || !/^\w/.test(token)))
      return new TextEncoder().encode(sql.slice(0, i)).length;
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const end = sql.indexOf(c === "[" ? "]" : c, i + 1);
      if (end < 0) return undefined;
      i = end + 1;
    } else if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end + 1;
    } else if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
    } else if (/\w/.test(c)) {
      while (i < sql.length && /\w/.test(sql[i])) i++;
    } else i++;
  }
  return undefined;
}

/** A driver's SQLite error as workerd throws it to JS, or the error itself when it is no SQLite error. */
export function workerdSqlError(e: unknown, sql?: string): unknown {
  const code = resultCode(e);
  if (code === undefined) return e;
  const primary = code & 0xff;
  const name = PRIMARY[primary];
  if (!name) return e;
  let message = sqliteMessage(e);
  const offset = sql === undefined ? undefined : syntaxErrorOffset(message, sql);
  if (offset !== undefined) message += ` at offset ${offset}`;
  message += `: ${name}`;
  const extended = EXTENDED[primary]?.[code >> 8];
  if (code !== primary && extended) message += ` (extended: SQLITE_${extended})`;
  return new Error(message, { cause: e });
}
