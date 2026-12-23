/** `node:os` for browsers (nodejs_compat): constants and harmless answers, no host facts. */
import { constants } from "./os-constants.js";

export { constants };
export const EOL = "\n";
export const devNull = "/dev/null";
export const platform = () => "linux";
export const type = () => "Linux";
export const arch = () => "wasm";
export const release = () => "";
export const hostname = () => "localhost";
export const homedir = () => "/";
export const tmpdir = () => "/tmp";
export const endianness = () => "LE";
export const cpus = () => [];
export const totalmem = () => 0;
export const freemem = () => 0;
export const uptime = () => 0;
export const loadavg = () => [0, 0, 0];
export const networkInterfaces = () => ({});
export const availableParallelism = () => 1;
export const machine = () => "wasm";
export const version = () => "";
export const userInfo = () => ({});
export const getPriority = () => 0;
export const setPriority = () => {};

export default {
  EOL,
  devNull,
  platform,
  type,
  arch,
  release,
  hostname,
  homedir,
  tmpdir,
  endianness,
  cpus,
  totalmem,
  freemem,
  uptime,
  loadavg,
  networkInterfaces,
  availableParallelism,
  machine,
  version,
  userInfo,
  getPriority,
  setPriority,
  constants,
};
