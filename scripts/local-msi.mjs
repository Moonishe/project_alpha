// validateVersions enforces release channel rules before packaging.
// Keep SemVer in the app and use the numeric revision only for WiX.
export function localMsiConfig(semver) {
  const match = typeof semver === "string" &&
    /^(0|[1-9]\d*)[.](0|[1-9]\d*)[.](0|[1-9]\d*)(?:-(?:unstable|alpha)[.](0|[1-9]\d*))?$/.exec(semver);
  if (!match || +match[1] > 255 || +match[2] > 255 || +match[3] > 65535 || +match[4] > 65535) {
    throw new Error("Invalid Windows Installer version: " + semver);
  }
  const bundle = { createUpdaterArtifacts: false };
  if (match[4] !== undefined) {
    bundle.windows = { wix: { version: match.slice(1).join(".") } };
  }
  return { bundle };
}
