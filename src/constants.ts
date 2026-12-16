declare const VERSION_INFO: BuildVersion;

export interface BuildVersion {
  releaseDate: string;
  buildNumber: string;
  buildRef: string;
  buildCommit: string;
}

export const PRODUCT_NAME = "Numaeel";

// make.ts writes VERSION_INFO into the bundle with esbuild `define`; `npm run start` runs src
// directly through aws-architect with no bundle step, where VERSION_INFO does not exist.
export const BUILD_VERSION: BuildVersion = typeof VERSION_INFO === "undefined"
  ? { releaseDate: "not-bundled--running-from-source", buildNumber: "local", buildRef: "local", buildCommit: "local" }
  : VERSION_INFO;
