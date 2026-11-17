// Regenerates the ts-rs bindings. cargo MUST run with cwd = src-tauri:
// the export env (TS_RS_LARGE_INT=number) lives in src-tauri/.cargo/config.toml,
// and cargo discovers config from the working directory — not from
// --manifest-path. Running from the repo root silently exports bigint
// instead of number and breaks the type-equivalence guard.
import { spawnSync } from "node:child_process";

const result = spawnSync("cargo", ["test", "--lib"], {
  cwd: "src-tauri",
  stdio: "inherit",
  shell: true,
});
process.exit(result.status ?? 1);