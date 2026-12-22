import { describe, expect, it } from "vitest";
import { execLines } from "../cellb/exec-lines";

describe("execLines: a schema file as D1's exec() takes it (one statement per line)", () => {
  it("puts each statement on its own line and drops comments", () => {
    expect(
      execLines(
        "-- a table\nCREATE TABLE t (\n  a TEXT, -- note\n  b INT\n);\n\nCREATE INDEX i ON t(a);\n",
      ),
    ).toBe("CREATE TABLE t ( a TEXT, b INT );\nCREATE INDEX i ON t(a);");
  });
  it("keeps a trigger's BEGIN ... END; body in one statement", () => {
    expect(
      execLines(
        "CREATE TRIGGER x AFTER INSERT ON t\nBEGIN\n  INSERT INTO u VALUES (1);\n  DELETE FROM v;\nEND;\nSELECT 1;",
      ),
    ).toBe(
      "CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO u VALUES (1); DELETE FROM v; END;\nSELECT 1;",
    );
  });
  it("leaves string literals as written", () => {
    expect(execLines("INSERT INTO t VALUES ('a  -- b;\n c', 'it''s');")).toBe(
      "INSERT INTO t VALUES ('a  -- b;\n c', 'it''s');",
    );
  });
});
