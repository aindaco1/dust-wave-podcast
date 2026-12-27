import { assertConsumerPin } from "../shared/dust-wave-platform/packages/test-core/src/consumer-pin.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PLATFORM_COMMIT = "a913553dd0f923fcb3e59f54833b23f4e3976ac1";
const PLATFORM_PACKAGES = {
  "@dustwave/admin-shell": "0.30.0",
  "@dustwave/media-core": "0.7.1",
  "@dustwave/tax-core": "0.4.1",
  "@dustwave/timed-text": "0.12.0",
  "@dustwave/worker-core": "0.27.0"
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
