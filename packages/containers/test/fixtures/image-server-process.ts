// A separate Node process that holds the test images (a git repository in its memory) and serves them on a TCP socket: each
// connection is a MessagePort (vcs-utils-node's socket adapter carries its bytes, and
// messagePortOverBytes its messages), on which serveImages answers. It prints one JSON line,
// { port, pid, images: { name: commit } }, then serves until it is killed.
import { listenSocketPorts } from "@statewalker/vcs-utils-node/files";
import { duplexOverPort } from "@statewalker/webrun-rpc";
import { messagePortOverBytes, serveImages } from "../../src/images/index.ts";
import { buildTestImages } from "./test-images.ts";

const { images, source } = await buildTestImages();
const server = await listenSocketPorts({ port: 0 }, (socketPort) => {
  const call = duplexOverPort(socketPort);
  socketPort.start();
  serveImages(messagePortOverBytes(call), source);
});
const address = server.address as { port: number };
process.stdout.write(
  `${JSON.stringify({ port: address.port, pid: process.pid, images: Object.fromEntries(images.map((i) => [i.name, i.commit])) })}\n`,
);
