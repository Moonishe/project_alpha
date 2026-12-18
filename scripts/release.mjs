#!/usr/bin/env node
/**
 * Release orchestration for Moonishe/project_alpha (Ellada ecosystem).
 *
 * Commands:
 *   npm run build:msi [-- --dry-run]  (local Windows installer only)
 *   node scripts/release.mjs prepare --channel <unstable|stable>
 *   node scripts/release.mjs publish --channel <unstable|stable> --release-id <id>
 */
import { localMsiConfig } from "./local-msi.mjs";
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

function normalizeChannel(raw) {
  if (raw === "alpha" || raw === "unstable") return "unstable";
  if (raw === "stable") return "stable";
  throw new Error(`Unsupported channel '${raw}' (expected 'unstable' or 'stable')`);
}

function compareSemver(a, b) {
  const parse = (v) => {
    const clean = String(v).trim().replace(/^v/i, "").split("+")[0];
    const dash = clean.indexOf("-");
    const core = (dash >= 0 ? clean.slice(0, dash) : clean).split(".").map((s) => Number.parseInt(s, 10));
    const pre = dash >= 0 ? clean.slice(dash + 1).split(".") : [];
    return { core, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa.core[i] || 0) - (pb.core[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? BigInt(sa) : null;
    const nb = /^\d+$/.test(sb) ? BigInt(sb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1;
    }
  }
  return 0;
}

function validateVersions(channel) {
  const normalizedChannel = normalizeChannel(channel);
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

  const coreRe = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  const unstableRe = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(unstable|alpha)\.(0|[1-9]\d*)$/;

  const formatThreeDigit = (n) => `${Math.floor(n / 1000)}.${String(n % 1000).padStart(3, "0")}`;

  if (normalizedChannel === "unstable") {
    const m = unstableRe.exec(semver);
    if (!m) {
      throw new Error(
        `Unstable channel requires a canonical 'X.Y.Z-unstable.<N>' or 'X.Y.Z-alpha.<N>' SemVer, got '${semver}'`,
      );
    }
    if (m[1] === "0" && m[2] === "0" && m[4] === "unstable") {
      const n = Number(m[3]);
      if (n <= 0 || n % 10 === 0) {
        throw new Error(
          `Unstable 0.0.N-unstable.1 release cannot use a multiple of 10 (reserved for Stable): got '${semver}'`,
        );
      }
      const expectedDisplay = formatThreeDigit(n);
      if (release.displayVersion !== expectedDisplay) {
        throw new Error(
          `release.json displayVersion mismatch: expected '${expectedDisplay}' for '${semver}', got '${release.displayVersion}'`,
        );
      }
    }
  } else {
    const m = coreRe.exec(semver);
    if (!m) {
      throw new Error(`Stable channel requires a canonical 'X.Y.Z' SemVer without prerelease/build metadata, got '${semver}'`);
    }
    if (m[1] === "0" && m[2] === "0") {
      const n = Number(m[3]);
      if (n <= 0 || n % 10 !== 0) {
        throw new Error(
          `Stable 0.0.N release must be a multiple of 10 (e.g. 0.0.10 -> 0.010, 0.0.20 -> 0.020), got '${semver}'`,
        );
      }
      const expectedDisplay = formatThreeDigit(n);
      if (release.displayVersion !== expectedDisplay) {
        throw new Error(
          `release.json displayVersion mismatch: expected '${expectedDisplay}' for '${semver}', got '${release.displayVersion}'`,
        );
      }
    }
  }

  const pubkey = (tauriConf.plugins?.updater?.pubkey ?? "").trim();
  if (!pubkey || pubkey.includes("PLACEHOLDER") || pubkey.includes("TODO")) {
    throw new Error("Refusing release build: plugins.updater.pubkey in src-tauri/tauri.conf.json is empty.");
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

function resolveCommitishSha(repo, refName) {
  if (!refName) return null;
  if (/^[0-9a-f]{40}$/i.test(refName)) return refName.toLowerCase();
  try {
    const commit = JSON.parse(ghApi([`repos/${repo}/commits/${encodeURIComponent(refName)}`]));
    return typeof commit?.sha === "string" ? commit.sha.toLowerCase() : null;
  } catch (err) {
    const stderrText = Buffer.isBuffer(err?.stderr)
      ? err.stderr.toString("utf8")
      : String(err?.stderr ?? "");
    if (/\(HTTP 404\)|\(HTTP 422\)/.test(stderrText)) {
      return null;
    }
    throw err;
  }
}

function findReleaseByTag(repo, tag) {
  const raw = ghApi([
    `repos/${repo}/releases?per_page=100`,
    "--paginate",
    "--jq",
    `.[] | select(.tag_name == ${JSON.stringify(tag)}) | {id, tag_name, draft, target_commitish}`,
  ]);
  if (!raw) return null;
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim().length > 0);
  return firstLine ? JSON.parse(firstLine) : null;
}

function formatManifestNotes(release, relBody) {
  if (Array.isArray(release.notes)) {
    const lines = release.notes.map((line) => String(line).trim()).filter(Boolean);
    if (lines.length > 0) return lines.map((line) => `- ${line}`).join("\n");
  } else if (typeof release.notes === "string" && release.notes.trim()) {
    return release.notes.trim();
  }
  if (typeof relBody === "string" && relBody.trim()) {
    return relBody.trim();
  }
  return `project_alpha ${release.semver} — «${release.codename}»`;
}

function ensureTagAtExpectedSha(repo, tag, expectedSha) {
  if (!expectedSha) return;
  const existingTagSha = resolveTagCommit(repo, tag);
  if (existingTagSha) {
    if (existingTagSha.toLowerCase() !== expectedSha.toLowerCase()) {
      throw new Error(
        `Tag ${tag} points to commit ${existingTagSha}, refusing to publish binaries built from ${expectedSha}.`,
      );
    }
    return;
  }
  try {
    ghApi([
      `repos/${repo}/git/refs`,
      "-X",
      "POST",
      "-f",
      `ref=refs/tags/${tag}`,
      "-f",
      `sha=${expectedSha}`,
    ]);
  } catch (err) {
    const racedSha = resolveTagCommit(repo, tag);
    if (racedSha && racedSha.toLowerCase() === expectedSha.toLowerCase()) {
      return;
    }
    throw err;
  }
}

function inspectFeedTagForDowngrade(repo, feedTag, nextVersion) {
  let existing = null;
  try {
    existing = JSON.parse(ghApi([`repos/${repo}/releases/tags/${feedTag}`]));
  } catch (err) {
    const stderrText = Buffer.isBuffer(err?.stderr)
      ? err.stderr.toString("utf8")
      : String(err?.stderr ?? "");
    if (!/\(HTTP 404\)/.test(stderrText)) {
      throw err;
    }
  }
  if (!existing) return null;
  const prevManifestAsset = (existing.assets || []).find((a) => a.name === "latest.json");
  if (prevManifestAsset) {
    const prevRaw = ghApiBuffer([
      "-H",
      "Accept: application/octet-stream",
      `repos/${repo}/releases/assets/${prevManifestAsset.id}`,
    ]).toString("utf8");
    const prevManifest = JSON.parse(prevRaw);
    if (prevManifest?.version && compareSemver(nextVersion, prevManifest.version) < 0) {
      throw new Error(
        `Refusing to move feed '${feedTag}' backward from ${prevManifest.version} to ${nextVersion}.`,
      );
    }
  }
  return existing;
}

function cmdPrepare(rawChannel) {
  const channel = normalizeChannel(rawChannel);
  const release = validateVersions(channel);
  if (process.env.GITHUB_ACTIONS === "true" && !process.env.TAURI_SIGNING_PRIVATE_KEY) {
    throw new Error("Refusing release build: TAURI_SIGNING_PRIVATE_KEY secret is not configured.");
  }
  const repo = release.repository;
  const tag = `v${release.semver}`;
  const expectedSha = process.env.GITHUB_SHA || "";

  const existingTagSha = expectedSha ? resolveTagCommit(repo, tag) : null;
  if (expectedSha && existingTagSha && existingTagSha.toLowerCase() !== expectedSha.toLowerCase()) {
    throw new Error(
      `Tag ${tag} already points to commit ${existingTagSha}, refusing to build from ${expectedSha}.`,
    );
  }

  const match = findReleaseByTag(repo, tag);

  if (match && !match.draft) {
    throw new Error(`Release ${tag} is already published; bump release.json before releasing again.`);
  }

  let releaseId;
  if (match) {
    if (expectedSha && !existingTagSha && match.target_commitish) {
      const resolvedTargetSha = resolveCommitishSha(repo, match.target_commitish);
      if (!resolvedTargetSha || resolvedTargetSha !== expectedSha.toLowerCase()) {
        throw new Error(
          `Existing draft ${tag} targets ${match.target_commitish} (${resolvedTargetSha ?? "unresolved"}), refusing reuse for ${expectedSha}.`,
        );
      }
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
        `name=project_alpha ${tag} (${channel === "unstable" ? `Unstable α ${release.displayVersion}` : `Stable ${release.semver}`})`,
        "-f",
        `body=${body}`,
        "-F",
        "draft=true",
        "-F",
        `prerelease=${channel === "unstable"}`,
      ]),
    );
    releaseId = created.id;
  }

  writeOutput("release_id", String(releaseId));
  writeOutput("version", release.semver);
  writeOutput("display_version", release.displayVersion);
  console.log(`Prepared draft release ${tag} (id=${releaseId}, channel=${channel})`);
}

function promoteFeedTag(repo, feedTag, title, notes, manifestPath, nextVersion) {
  const existing = inspectFeedTagForDowngrade(repo, feedTag, nextVersion);

  if (existing) {
    // Keep rolling channel alias published, prerelease, and excluded from GitHub Latest.
    ghApi([
      `repos/${repo}/releases/${existing.id}`,
      "-X",
      "PATCH",
      "-F",
      "draft=false",
      "-F",
      "prerelease=true",
      "-f",
      "make_latest=false",
    ]);
  } else {
    execFileSync(
      "gh",
      [
        "release",
        "create",
        feedTag,
        "--repo",
        repo,
        "--prerelease",
        "--title",
        title,
        "--notes",
        notes,
      ],
      { stdio: "inherit" },
    );
  }
  execFileSync("gh", ["release", "upload", feedTag, manifestPath, "--repo", repo, "--clobber"], {
    stdio: "inherit",
  });
}

function cmdPublish(rawChannel, releaseId) {
  const channel = normalizeChannel(rawChannel);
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
  if (rel.tag_name !== tag) {
    throw new Error(`Release ID ${releaseId} belongs to tag '${rel.tag_name}', expected '${tag}'.`);
  }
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

    // Pre-flight rollback checks BEFORE mutating/publishing the versioned release.
    if (channel === "stable") {
      try {
        const currentLatest = JSON.parse(ghApi([`repos/${repo}/releases/latest`]));
        if (currentLatest?.tag_name && compareSemver(release.semver, currentLatest.tag_name) < 0) {
          throw new Error(
            `Refusing to move Stable latest feed backward from ${currentLatest.tag_name} to ${tag}.`,
          );
        }
      } catch (err) {
        const stderrText = Buffer.isBuffer(err?.stderr)
          ? err.stderr.toString("utf8")
          : String(err?.stderr ?? "");
        if (!/\(HTTP 404\)/.test(stderrText)) {
          throw err;
        }
      }
    } else {
      inspectFeedTagForDowngrade(repo, "unstable-latest", release.semver);
      if (/-alpha\.\d+$/.test(release.semver)) {
        inspectFeedTagForDowngrade(repo, "alpha-latest", release.semver);
      }
    }

    // Populate release notes into latest.json so both Stable and Unstable clients display them.
    manifest.notes = formatManifestNotes(release, rel.body);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    // Secure tag -> GITHUB_SHA identity right before publishing so external tag moves cannot mislabel binaries.
    ensureTagAtExpectedSha(repo, tag, process.env.GITHUB_SHA || "");

    // Upload enriched latest.json back to the versioned draft release BEFORE making it public.
    const existingLatestAsset = assets.find((a) => a.name === "latest.json");
    if (existingLatestAsset) {
      ghApi([`repos/${repo}/releases/assets/${existingLatestAsset.id}`, "-X", "DELETE"]);
    }
    const uploadUrl = `https://uploads.github.com/repos/${repo}/releases/${releaseId}/assets?name=latest.json`;
    execFileSync(
      "gh",
      [
        "api",
        uploadUrl,
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json",
        "--input",
        manifestPath,
      ],
      { stdio: "inherit" },
    );

    // Publish the immutable versioned release first.
    // Note: GitHub expects `make_latest` as a string ("true" | "false"), not JSON boolean.
    ghApi([
      `repos/${repo}/releases/${releaseId}`,
      "-X",
      "PATCH",
      "-F",
      "draft=false",
      "-F",
      `prerelease=${channel === "unstable"}`,
      "-f",
      `make_latest=${channel === "stable" ? "true" : "false"}`,
    ]);

    // Promote validated latest.json to `unstable-latest` for unstable releases.
    // Also promote `-alpha.<N>` bridge releases to legacy `alpha-latest` so older
    // `v0.0.1-alpha.1` installs can seamlessly upgrade onto the new Unstable updater.
    if (channel === "unstable") {
      promoteFeedTag(
        repo,
        "unstable-latest",
        "project_alpha Unstable Update Channel",
        "Rolling updater manifest pointer (`latest.json`) for the Unstable channel. Installer assets always live on immutable `v*` release tags.",
        manifestPath,
        release.semver,
      );
      if (/-alpha\.\d+$/.test(release.semver)) {
        promoteFeedTag(
          repo,
          "alpha-latest",
          "project_alpha Legacy Alpha Bridge Channel",
          "Compatibility bridge manifest (`latest.json`) upgrading `v0.0.1-alpha.1` installs to the Unstable channel.",
          manifestPath,
          release.semver,
        );
      }
    }

    console.log(`Published ${tag} (channel=${channel})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function cmdLocalMsi(args) {
  if (args.length && (args.length !== 1 || args[0] !== "--dry-run")) {
    throw new Error("Usage: npm run build:msi [-- --dry-run]");
  }
  const { semver } = validateVersions(readJson("release.json").semver.includes("-") ? "unstable" : "stable");
  const config = localMsiConfig(semver);
  if (args.length) {
    console.log(JSON.stringify(config));
    return;
  }
  if (process.platform !== "win32") throw new Error("MSI packaging requires Windows");
  const cli = fileURLToPath(import.meta.resolve("@tauri-apps/cli/tauri.js"));
  execFileSync(process.execPath, [
    cli, "build", "--no-sign", "--bundles", "msi", "--config", JSON.stringify(config), "--", "--locked",
  ], {
    cwd: ROOT, stdio: "inherit",
  });
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
if (cmd === "local-msi") {
  cmdLocalMsi(process.argv.slice(3));
} else if (cmd === "prepare") {
  cmdPrepare(flags.channel);
} else if (cmd === "publish") {
  cmdPublish(flags.channel, flags["release-id"]);
} else {
  console.error("Usage: node scripts/release.mjs <prepare|publish> --channel <unstable|stable> [--release-id <id>]");
  process.exit(1);
}
