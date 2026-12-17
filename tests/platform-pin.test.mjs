import { assertConsumerPin } from "../shared/dust-wave-platform/packages/test-core/src/consumer-pin.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PLATFORM_COMMIT = "1052735303650a97137dfba6f9d95376f1a56f27";
const PLATFORM_PACKAGES = {
  "@dustwave/admin-shell": "0.24.0",
  "@dustwave/media-core": "0.7.1",
  "@dustwave/tax-core": "0.4.1",
  "@dustwave/timed-text": "0.11.2",
  "@dustwave/worker-core": "0.23.0"
};
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

function readJson(path) {
  return JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
}

describe("shared platform pin", () => {
  it("uses the reviewed immutable checkout and canonical HTTPS remote", () => {
    assertConsumerPin({
      root: REPO_ROOT,
      expectedCommit: PLATFORM_COMMIT,
      packages: Object.fromEntries(Object.entries(PLATFORM_PACKAGES).map(
        ([name, version]) => [name.slice("@dustwave/".length), version]
      ))
    });
  });

  it("keeps every local package dependency and lock entry aligned", () => {
    const manifest = readJson("package.json");
    const lock = readJson("package-lock.json");

    for (const [name, version] of Object.entries(PLATFORM_PACKAGES)) {
      const directory = name.slice("@dustwave/".length);
      const packagePath = `shared/dust-wave-platform/packages/${directory}`;
      const sharedManifest = readJson(`${packagePath}/package.json`);

      expect(manifest.dependencies?.[name]).toBe(`file:${packagePath}`);
      expect(sharedManifest).toMatchObject({ name, version });
      expect(lock.packages?.[`node_modules/${name}`]).toMatchObject({
        resolved: packagePath,
        link: true
      });
      expect(lock.packages?.[packagePath]).toMatchObject({ name, version });
    }
  });
});
