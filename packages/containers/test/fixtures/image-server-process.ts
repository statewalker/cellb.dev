// A separate Node process that holds the test images and serves them on a TCP socket: each
// connection is a MessagePort (vcs-utils-node's socket adapter carries its bytes, and
// messagePortOverBytes its messages), on which serveImages answers. It prints one JSON line,
// { port, pid, images: { name: commit } }, then serves until it is killed.
import { listenSocketPorts } from "@statewalker/vcs-utils-node/files";
import type { FilesApi } from "@statewalker/webrun-files";
import { duplexOverPort } from "@statewalker/webrun-rpc";
import { messagePortOverBytes, serveImages } from "../../src/images/index.ts";
import { buildTestImages } from "./test-images.ts";

const images = await buildTestImages();
const byCommit = new Map(images.map((i) => [i.commit, i]));
const server = await listenSocketPorts({ port: 0 }, (socketPort) => {
  const call = duplexOverPort(socketPort);
  socketPort.start();
  serveImages(messagePortOverBytes(call), async (commit) => {
    const image = byCommit.get(commit);
    if (!image) throw Object.assign(new Error(`no image ${commit}`), { code: "ENOENT" });
    return { files: (await image.open()) as FilesApi, config: image.config };
  });
});
const address = server.address as { port: number };
process.stdout.write(
  `${JSON.stringify({ port: address.port, pid: process.pid, images: Object.fromEntries(images.map((i) => [i.name, i.commit])) })}\n`,
);
