// D1's `exec()` runs one statement per line (workerd's d1-api.ts splits its input on "\n", as
// Cloudflare's D1 does), so a schema file with statements spread over several lines cannot be
// handed to it as written. `execLines` rewrites such a file as one statement per line: `--`
// comments dropped, whitespace outside string literals collapsed, a `CREATE TRIGGER`'s
// `BEGIN ... END;` body kept in its statement.

/** The statements of a SQL script, each on one line, in order. */
export function execLines(sql: string): string {
  const statements: string[] = [];
  let current = "";
  let inTrigger = false;
  let i = 0;
  const pushSpace = () => {
    if (current !== "" && !current.endsWith(" ")) current += " ";
  };
  while (i < sql.length) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      pushSpace();
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) break;
        if (sql[j] === c) {
          if (sql[j + 1] === c) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      current += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (/\s/.test(c)) {
      pushSpace();
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
      const word = sql.slice(i, j);
      const upper = word.toUpperCase();
      if (upper === "TRIGGER" && /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?$/i.test(current)) {
        inTrigger = true;
      }
      current += word;
      i = j;
      if (inTrigger && upper === "END" && /^\s*;/.test(sql.slice(i))) inTrigger = false;
      continue;
    }
    current += c;
    i++;
    if (c === ";" && !inTrigger) {
      const s = current.trim();
      if (s !== ";") statements.push(s);
      current = "";
    }
  }
  const rest = current.trim();
  if (rest !== "") statements.push(rest);
  return statements.join("\n");
}
