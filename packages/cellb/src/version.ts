/**
 * This package's version. The build (scripts/build.mjs) writes the published one into
 * dist/version.js from package.json; the workspace's sources read this placeholder.
 */
export const VERSION: string = "0.0.0-workspace";

/**
 * The published build's id: a hash of its files, written by scripts/build.mjs. It names the disk
 * folder of prepared code (project/prepared-cache.ts). The sources have none.
 */
export const BUILD_ID: string = "";
