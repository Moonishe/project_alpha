import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const ciWorkflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

test("release workflow pins every third-party action to a full commit SHA", () => {
  const actionRefs = [...workflow.matchAll(/^\s*-\s+uses:\s*([^\s#]+)/gm)].map((match) => match[1]);
  assert.ok(actionRefs.length > 0, "expected release workflow to use pinned actions");
  for (const ref of actionRefs) {
    assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${ref} must use an immutable full commit SHA`);
  }
});

test("manual releases reject non-main refs while main pushes still create versioned releases", () => {
  assert.match(workflow, /if: github\.event_name == 'workflow_dispatch' && github\.ref != 'refs\/heads\/main'/);
  assert.match(workflow, /push:\r?\n\s+branches: \[main\]\r?\n\s+paths:\r?\n\s+- release\.json/);
  assert.match(workflow, /tagName: v\$\{\{ needs\.prepare\.outputs\.version \}\}/);
});

test("CI workflow pins every third-party action to a full commit SHA", () => {
  const actionRefs = [...ciWorkflow.matchAll(/^\s*-\s+uses:\s*([^\s#]+)/gm)].map((match) => match[1]);
  assert.ok(actionRefs.length > 0, "expected CI workflow to use pinned actions");
  for (const ref of actionRefs) {
    assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${ref} must use an immutable full commit SHA`);
  }
});

test("release workflow pins Node and Rust toolchains", () => {
  assert.deepEqual(
    [...workflow.matchAll(/^\s*node-version:\s*(\S+)/gm)].map((match) => match[1]),
    ["24.22.0", "24.22.0", "24.22.0"],
  );
  assert.equal([...workflow.matchAll(/^\s*toolchain:\s*1\.100\.0\s*$/gm)].length, 1);
  assert.equal([...ciWorkflow.matchAll(/^\s*node-version:\s*24\.22\.0\s*$/gm)].length, 1);
  assert.equal([...ciWorkflow.matchAll(/^\s*toolchain:\s*1\.100\.0\s*$/gm)].length, 1);
});

test("release signing key is scoped to the artifact build step, not draft preparation", () => {
  const prepareJob = workflow.match(/^  prepare:\n(?<body>[\s\S]*?)(?=^  build:)/m)?.groups?.body;
  const buildJob = workflow.match(/^  build:\n(?<body>[\s\S]*?)(?=^  publish:)/m)?.groups?.body;
  const publishJob = workflow.match(/^  publish:\n(?<body>[\s\S]*)$/m)?.groups?.body;
  assert.ok(prepareJob);
  assert.ok(buildJob);
  assert.ok(publishJob);
  assert.doesNotMatch(prepareJob, /TAURI_SIGNING_PRIVATE_KEY/);
  const signingStepStart = buildJob.indexOf("      - uses: tauri-apps/tauri-action@");
  const signingStepEnd = buildJob.indexOf("\n      - ", signingStepStart + 1);
  const signingStep = signingStepStart < 0
    ? ""
    : buildJob.slice(signingStepStart, signingStepEnd < 0 ? undefined : signingStepEnd);
  assert.ok(signingStep, "expected a pinned Tauri artifact build step");
  assert.match(signingStep, /^        env:\r?\n(?:          [^\r\n]*\r?\n)*          TAURI_SIGNING_PRIVATE_KEY:/m);
  assert.doesNotMatch(buildJob.replace(signingStep, ""), /TAURI_SIGNING_PRIVATE_KEY/);
  assert.doesNotMatch(publishJob, /TAURI_SIGNING_PRIVATE_KEY/);
});

test("release token write permission is limited to publishing jobs", () => {
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  const lines = workflow.split(/\r?\n/);
  for (const job of ["prepare", "build", "publish"]) {
    const start = lines.indexOf(`  ${job}:`);
    assert.notEqual(start, -1, `expected ${job} job`);
    const nextJob = lines.findIndex((line, index) => index > start && /^  [\w-]+:$/.test(line));
    const jobBody = lines.slice(start + 1, nextJob < 0 ? undefined : nextJob).join("\n");
    assert.match(jobBody, /^    permissions:\n      contents: write$/m);
  }
});
