// CamelRun on cellb in Node, against its checkout (`pnpm checkout`); skipped without one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "@statewalker/cellb/node";
import { lastUserText, startFakeOpenAi } from "@statewalker/fake-openai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasBundle, newSecrets, writeProject } from "../src/project.ts";
import { serveNode } from "../src/serve-node.ts";
import { CALLER_TOOL, Camel, notRun, scenario, serveCallerTool } from "./scenario.ts";

// The model endpoint is on 127.0.0.1, which cellb after 0.30.0 refuses Worker code, as workerd serve
// does, unless the host opens it (typed loosely while the examples use 0.30.0).
const PRIVATE_NETWORK = { network: { allow: ["public", "private"] } } as object;

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "camelrun-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const load = () => loadProject(join(work, "project"), { data: join(work, "data") });

describe.skipIf(!hasBundle())("CamelRun on cellb in Node", () => {
  it("runs agents, their tools, streams and schedules, and keeps them over a restart", async () => {
    const secrets = await newSecrets();
    writeProject(join(work, "project"), {
      ...secrets,
      TOOL_IDENTITY_ISSUER: "http://camelrun.local/v2",
    });
    let project = await load();
    try {
      expect(notRun(project.unsupported)).toEqual([]);
      const camel = await Camel.signUp(project, secrets.ADMIN_SECRET, "node");
      const answers = await scenario(camel);
      expect(answers.echo).toContain("hello cellb");
      expect(answers.events).toBe(true);
      expect(answers.code).toContain("42");
      expect(answers.file).toContain("kept in a repository");
      expect(answers.together).toEqual(
        ["a", "b", "c", "d"].map((name) => expect.stringContaining(`question-${name}`)),
      );
      expect(answers.callerTool).toContain("answered by the caller");
      expect(answers.scheduled).toBe(true);
      expect(answers.anthropic).toContain("hello from the SDK");
      expect(answers.signingKeys).toEqual([expect.any(String)]);

      await project.close();
      project = await load();
      const history = await new Camel(project, camel.apiKey).history("chat");
      expect(history).toContain("hello cellb");
      expect(history).toContain("scheduled hello");
    } finally {
      await project.close();
    }
  });

  it("asks an OpenAI-compatible model with the tenant's own key", async () => {
    const llm = await startFakeOpenAi({
      reply: (request) => ({ text: `heard: ${lastUserText(request)}` }),
    });
    const secrets = await newSecrets();
    // CamelRun takes a plain-http model endpoint only outside its production backend.
    writeProject(join(work, "project"), { ...secrets, CAMELFS_BACKEND: "http" });
    const project = await loadProject(join(work, "project"), {
      data: join(work, "data"),
      ...PRIVATE_NETWORK,
    });
    try {
      const camel = await Camel.signUp(project, secrets.ADMIN_SECRET, "model");
      await camel.json("PUT", "/v2/providers/openrouter", {
        apiKey: "test-key",
        baseUrl: llm.baseUrl,
      });
      await camel.agent("model", { model: "openrouter/openai/gpt-4o-mini" });
      expect(await camel.ask("model", "are you there?")).toContain("heard: are you there?");
      expect(llm.requests).toHaveLength(1);
      expect(llm.authorizations).toEqual(["Bearer test-key"]);
    } finally {
      await project.close();
      await llm.close();
    }
  });

  it("answers over HTTP and WebSocket on a port", async () => {
    const secrets = await newSecrets();
    writeProject(join(work, "project"), secrets);
    const project = await load();
    const server = await serveNode((request) => project.fetch(request));
    try {
      const overHttp = {
        fetch: (r: Request) => fetch(r.url.replace("http://camelrun.local", server.url), r),
      };
      const camel = await Camel.signUp(overHttp, secrets.ADMIN_SECRET, "http");
      await camel.agent("caller", { tools: [CALLER_TOOL] });
      const socket = new WebSocket(
        `${server.url.replace("http", "ws")}/v2/agents/caller/ws?token=${camel.apiKey}`,
      );
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = () => reject(new Error("the WebSocket failed"));
      });
      await serveCallerTool(socket, "answered over a port");
      expect(await camel.ask("caller", "[CALL:caller_name {}]")).toContain("answered over a port");
      socket.close();
    } finally {
      await server.close();
      await project.close();
    }
  });
});
