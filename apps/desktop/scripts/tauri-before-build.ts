/**
 * `tauri build`'s beforeBuildCommand: builds the frontend with `vite build`.
 *
 * A release job compiles the shell once with a placeholder sidecar, then runs `tauri build` again to
 * bundle it with the real engine. It sets RUSTCODE_FRONTEND_BUILT=1 for that second run, so the
 * frontend is not rebuilt: fresh files in dist/ are newer than the shell's build script output, and
 * Cargo then recompiled the whole shell crate (about 1.5 min on every platform).
 */
if (process.env.RUSTCODE_FRONTEND_BUILT === "1") {
  console.log("dist/ was built by this job's first tauri build; reusing it");
  process.exit(0);
}

const build = Bun.spawnSync(["bun", "run", "build"], { stdio: ["inherit", "inherit", "inherit"] });
process.exit(build.exitCode ?? 1);
