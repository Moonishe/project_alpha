import assert from "node:assert/strict";
import test from "node:test";
import { localMsiConfig } from "./local-msi.mjs";

test("WiX gets the prerelease revision without overriding application SemVer", () => {
  assert.deepEqual(localMsiConfig("0.0.2-unstable.1"), {
    bundle: { createUpdaterArtifacts: false, windows: { wix: { version: "0.0.2.1" } } },
  });
  assert.equal(localMsiConfig("1.2.3-alpha.42").bundle.windows.wix.version, "1.2.3.42");
});

test("reject coerced versions and leading zeros in every MSI field", () => {
  for (const version of [["1.2.3"], "01.2.3", "1.02.3", "1.2.03", "1.2.3-alpha.04", "1.2.3-unstable.00"]) {
    assert.throws(() => localMsiConfig(version), /Invalid Windows Installer version/);
  }
});

test("stable builds keep Tauri's default MSI version", () => {
  assert.deepEqual(localMsiConfig("0.0.10"), { bundle: { createUpdaterArtifacts: false } });
});

test("reject invalid MSI components instead of truncating them", () => {
  assert.equal(localMsiConfig("255.255.65535-unstable.65535").bundle.windows.wix.version, "255.255.65535.65535");
  for (const version of ["256.0.0", "0.256.0", "1.2.65536", "1.2.3-unstable.65536", "1.2.3-beta.1"]) {
    assert.throws(() => localMsiConfig(version), /Invalid Windows Installer version/);
  }
});
