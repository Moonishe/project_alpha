#!/usr/bin/env node
/**
 * Release orchestration for Moonishe/project_alpha (Ellada ecosystem).
 *
 * Commands:
 *   node scripts/release.mjs prepare --channel <alpha|stable>
 *   node scripts/release.mjs publish --channel <alpha|stable> --release-id <id>
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--")) {
      flags[rest[i].slice(2)] = rest[i + 1];
      i += 1;
    }
  }
  return { cmd, flags };
}

function readJson(relPath) {
  return JSON.parse(readFileSync(join(ROOT, relPath), "utf8"));
}

function readCargoVersion() {
  const text = readFileSync(join(ROOT, "src-tauri", "Cargo.toml"), "utf8");
  const match = text.match(/^version\s*=\s*"([^"]+)"/m);
  if (!match) throw new Error("Unable to locate version in src-tauri/Cargo.toml");
  return match[1];
}

function validateVersions(channel) {
  const release = readJson("release.json");
  const pkg = readJson("package.json");
  const tauriConf = readJson("src-tauri/tauri.conf.json");
  const cargoVer = readCargoVersion();

  const semver = release.semver;
  if (pkg.version !== semver || tauriConf.version !== semver || cargoVer !== semver) {
    throw new Error(
      `Version mismatch: release.json=${semver}, package.json=${pkg.version}, tauri.conf.json=${tauriConf.version}, Cargo.toml=${cargoVer}`,
    );
  }

  if (channel === "alpha") {
    if (!/-alpha\.\d+$/.test(semver)) {
      throw new Error(`Alpha channel requires a '-alpha.<N>' SemVer suffix, got '${semver}'`);
    }
  } else if (channel === "stable") {
    if (semver.includes("-")) {
      throw new Error(`Stable channel forbids prerelease suffixes, got '${semver}'`);
    }
  } else {
    throw new Error(`Unsupported channel '${channel}'`);
  }

  const pubkey = (tauriConf.plugins?.updater?.pubkey ?? "").trim();
  if (!pubkey || pubkey.includes("PLACEHOLDER") || pubkey.includes("TODO")) {
    throw new Error("Refusing release build: plugins.updater.pubkey in src-tauri/tauri.conf.json is empty.");
  }
  if (process.env.GITHUB_ACTIONS === "true" && !process.env.TAURI_SIGNING_PRIVATE_KEY) {
    throw new Error("Refusing release build: TAURI_SIGNING_PRIVATE_KEY secret is not configured.");
  }

  return release;
}

function ghApi(args) {
  return execFileSync("gh", ["api", ...args], { encoding: "utf8" }).trim();
}

function writeOutput(key, val) {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${val}\n`);
  }
}

function ghApiBuffer(args) {
  return execFileSync("gh", ["api", ...args], { maxBuffer: 512 * 1024 * 1024 });
}

/**
 * Cryptographically verifies a Tauri/minisign signature against the committed
 * base64 public key from `src-tauri/tauri.conf.json`.
 */
function verifyMinisignSignature(pubkeyText, sigBase64, payload) {
  const pubLines = Buffer.from(pubkeyText.trim(), "base64")
    .toString("utf8")
    .trim()
    .split(/\r?\n/);
  const pubRaw = Buffer.from(pubLines[pubLines.length - 1].trim(), "base64");
  // Decoded Minisign public key starts with ASCII "Ed" (0x45 0x64, base64 "RW").
  if (pubRaw.length !== 42 || pubRaw.subarray(0, 2).toString("ascii") !== "Ed") {
    throw new Error("Invalid minisign public key format in tauri.conf.json");
  }
  const pubKeyId = pubRaw.subarray(2, 10);
  const ed25519Pub = pubRaw.subarray(10, 42);

  // Tauri updater manifests store the complete .sig file contents base64-encoded.
  const sigText = Buffer.from(sigBase64.trim(), "base64").toString("utf8").trim();
  const sigLines = sigText.split(/\r?\n/);
  if (sigLines.length < 4) {
    throw new Error("Malformed minisign signature payload in latest.json");
  }
  const sigRaw = Buffer.from(sigLines[1].trim(), "base64");
  if (sigRaw.length !== 74) {
    throw new Error(`Unexpected minisign signature length: ${sigRaw.length}`);
  }
  const sigAlg = sigRaw.subarray(0, 2).toString("ascii");
  const sigKeyId = sigRaw.subarray(2, 10);
  const sigBytes = sigRaw.subarray(10, 74);

  if (!pubKeyId.equals(sigKeyId)) {
    throw new Error("Signature key ID does not match plugins.updater.pubkey");
  }

  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const keyObj = createPublicKey({
    key: Buffer.concat([spkiPrefix, ed25519Pub]),
    format: "der",
    type: "spki",
  });

  const dataToVerify =
    sigAlg === "ED"
      ? createHash("blake2b512").update(payload).digest()
      : sigAlg === "Ed"
        ? payload
        : null;
  if (!dataToVerify) {
    throw new Error(`Unsupported minisign algorithm '${sigAlg}'`);
  }
  if (!cryptoVerify(null, dataToVerify, keyObj, sigBytes)) {
    throw new Error("Ed25519 payload signature verification failed");
  }

  // Also verify global signature over (sigBytes || trustedCommentText).
  const trustedPrefix = "trusted comment: ";
  if (!sigLines[2].startsWith(trustedPrefix)) {
    throw new Error("Missing trusted comment line in minisign signature");
  }
  const trustedComment = Buffer.from(sigLines[2].slice(trustedPrefix.length), "utf8");
  const globalSig = Buffer.from(sigLines[3].trim(), "base64");
  if (!cryptoVerify(null, Buffer.concat([sigBytes, trustedComment]), keyObj, globalSig)) {
    throw new Error("Ed25519 global signature verification failed");
  }
}

function resolveTagCommit(repo, tag) {
  let rawRef;
  try {
    rawRef = ghApi([`repos/${repo}/git/ref/tags/${tag}`]);
  } catch (err) {
    // Check ONLY gh stderr for the explicit "(HTTP 404)" marker — never err.message
    // (which includes the tag name itself, e.g. v0.0.1-alpha.404).
    const stderrText = Buffer.isBuffer(err?.stderr)
      ? err.stderr.toString("utf8")
      : String(err?.stderr ?? "");
    if (/\(HTTP 404\)/.test(stderrText)) {
      return null;
    }
    throw err;
  }

  const refObj = JSON.parse(rawRef);
  const obj = refObj.object;
  if (!obj || typeof obj.type !== "string" || typeof obj.sha !== "string") {
    throw new Error(`Malformed tag ref response for ${tag}`);
  }
  if (obj.type === "commit") return obj.sha;
  if (obj.type === "tag") {
    const annotated = JSON.parse(ghApi([`repos/${repo}/git/tags/${obj.sha}`]));
    if (annotated.object?.type !== "commit" || !annotated.object?.sha) {
      throw new Error(`Annotated tag ${tag} does not point to a commit`);
    }
    return annotated.object.sha;
  }
  throw new Error(`Unexpected git object type '${obj.type}' for tag ${tag}`);
}

function cmdPrepare(channel) {
  const release = validateVersions(channel);
  const repo = release.repository;
  const tag = `v${release.semver}`;
  const expectedSha = process.env.GITHUB_SHA || "";

  if (expectedSha) {
    const existingTagSha = resolveTagCommit(repo, tag);
    if (existingTagSha && existingTagSha !== expectedSha) {
      throw new Error(
        `Tag ${tag} already points to commit ${existingTagSha}, refusing to build from ${expectedSha}.`,
      );
    }
  }

  const existingPages = JSON.parse(ghApi([`repos/${repo}/releases`, "--paginate", "--slurp"]) || "[]");
  const releases = existingPages.flat();
  const match = releases.find((r) => r.tag_name === tag);

  if (match && !match.draft) {
    throw new Error(`Release ${tag} is already published; bump release.json before releasing again.`);
  }

  let releaseId;
  if (match) {
    if (expectedSha && match.target_commitish && match.target_commitish !== expectedSha) {
      throw new Error(
        `Existing draft ${tag} targets ${match.target_commitish}, refusing reuse for ${expectedSha}.`,
      );
    }
    releaseId = match.id;
  } else {
    const body = [
      `## project_alpha — Эллада α ${release.displayVersion} («${release.codename}»)`,
      `${release.calendar.russian} · ${release.calendar.ancientGreek}`,
      "",
      "- **Windows**: `project_alpha_*_x64-setup.exe` (NSIS installer with signed updater support).",
      "- **Linux**: `.AppImage` (with signed self-update), `.deb`, or `.rpm`.",
    ].join("\n");

    const created = JSON.parse(
      ghApi([
        `repos/${repo}/releases`,
        "-X",
        "POST",
        "-f",
        `tag_name=${tag}`,
        "-f",
        `target_commitish=${expectedSha || "main"}`,
        "-f",
        `name=project_alpha ${tag} (α ${release.displayVersion})`,
        "-f",
        `body=${body}`,
        "-F",
        "draft=true",
        "-F",
        `prerelease=${channel === "alpha"}`,
      ]),
    );
    releaseId = created.id;
  }

  writeOutput("release_id", String(releaseId));
  writeOutput("version", release.semver);
  writeOutput("display_version", release.displayVersion);
  console.log(`Prepared draft release ${tag} (id=${releaseId}, channel=${channel})`);
}

function cmdPublish(channel, releaseId) {
  if (!releaseId) throw new Error("--release-id is required for publish");
  const release = validateVersions(channel);
  const tauriConf = readJson("src-tauri/tauri.conf.json");
  const pubkey = (tauriConf.plugins?.updater?.pubkey ?? "").trim();
  if (!pubkey) {
    throw new Error("Cannot publish: plugins.updater.pubkey is empty in src-tauri/tauri.conf.json.");
  }
  const repo = release.repository;
  const tag = `v${release.semver}`;

  const rel = JSON.parse(ghApi([`repos/${repo}/releases/${releaseId}`]));
  const assets = rel.assets || [];
  const manifestAsset = assets.find((a) => a.name === "latest.json");
  if (!manifestAsset) {
    throw new Error(`Draft release ${releaseId} is missing updater manifest 'latest.json'.`);
  }

  const tmp = mkdtempSync(join(tmpdir(), "project-alpha-rel-"));
  try {
    const manifestPath = join(tmp, "latest.json");
    const rawManifest = ghApiBuffer([
      "-H",
      "Accept: application/octet-stream",
      `repos/${repo}/releases/assets/${manifestAsset.id}`,
    ]).toString("utf8");
    const manifest = JSON.parse(rawManifest);

    if (manifest.version !== release.semver) {
      throw new Error(`Manifest version mismatch: expected ${release.semver}, got ${manifest.version}`);
    }
    const expectedPrefix = `https://github.com/${repo}/releases/download/${tag}/`;
    for (const platform of ["windows-x86_64", "linux-x86_64"]) {
      const entry = manifest.platforms?.[platform];
      if (!entry?.signature || !entry?.url) {
        throw new Error(`Manifest is missing required platform '${platform}' signature or url.`);
      }
      if (!entry.url.startsWith(expectedPrefix)) {
        throw new Error(`Platform '${platform}' url does not target immutable release ${tag}: ${entry.url}`);
      }
      const assetName = decodeURIComponent(entry.url.slice(expectedPrefix.length));
      const matchedAsset = assets.find((a) => a.name === assetName);
      if (!matchedAsset) {
        throw new Error(`Manifest references missing asset '${assetName}' for platform '${platform}'.`);
      }
      const payload = ghApiBuffer([
        "-H",
        "Accept: application/octet-stream",
        `repos/${repo}/releases/assets/${matchedAsset.id}`,
      ]);
      verifyMinisignSignature(pubkey, entry.signature, payload);
    }

    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    // Publish the immutable versioned release first.
    // Note: GitHub expects `make_latest` as a string ("true" | "false"), not JSON boolean.
    ghApi([
      `repos/${repo}/releases/${releaseId}`,
      "-X",
      "PATCH",
      "-F",
      "draft=false",
      "-F",
      `prerelease=${channel === "alpha"}`,
      "-f",
      `make_latest=${channel === "stable" ? "true" : "false"}`,
    ]);

    // Promote validated latest.json to the `alpha-latest` prerelease channel when publishing alpha.
    if (channel === "alpha") {
      try {
        execFileSync("gh", ["release", "view", "alpha-latest", "--repo", repo], { stdio: "ignore" });
      } catch {
        execFileSync(
          "gh",
          [
            "release",
            "create",
            "alpha-latest",
            "--repo",
            repo,
            "--prerelease",
            "--title",
            "project_alpha Alpha Update Channel",
            "--notes",
            "Rolling updater manifest pointer (`latest.json`) for the Ellada Alpha channel. Installer assets always live on immutable `v*` release tags.",
          ],
          { stdio: "inherit" },
        );
      }
      execFileSync("gh", ["release", "upload", "alpha-latest", manifestPath, "--repo", repo, "--clobber"], {
        stdio: "inherit",
      });
    }

    console.log(`Published ${tag} (channel=${channel})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
if (cmd === "prepare") {
  cmdPrepare(flags.channel);
} else if (cmd === "publish") {
  cmdPublish(flags.channel, flags["release-id"]);
} else {
  console.error("Usage: node scripts/release.mjs <prepare|publish> --channel <alpha|stable> [--release-id <id>]");
  process.exit(1);
}
