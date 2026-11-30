import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";

const args = process.argv.slice(2);
const env = { ...process.env };
const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));

if (process.platform === "darwin" && ["dev", "build", "bundle"].includes(args[0])) {
  if (args.some((arg) => arg === "--target-dir" || arg.startsWith("--target-dir="))) {
    throw new Error("Set CARGO_TARGET_DIR to a path inside this checkout instead of passing --target-dir.");
  }
  const metadata = spawnSync("cargo", ["metadata", "--offline", "--no-deps", "--format-version=1"], {
    cwd: join(root, "src-tauri"), env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
  if (metadata.status !== 0) throw metadata.error ?? new Error("Could not resolve the Cargo target directory.");

  const requireApfs = (directory) => {
    if (spawnSync("/bin/df", ["-P", "-T", "apfs", directory], { stdio: "ignore" }).status !== 0) {
      throw new Error(`Oleafly builds require APFS on macOS: ${directory}`);
    }
  };
  const outputDirectory = (path) => {
    let parent = path;
    while (!existsSync(parent)) parent = dirname(parent);
    const directory = realpathSync(parent);
    const resolvedPath = resolve(directory, relative(parent, path));
    requireApfs(directory);
    if (!resolvedPath.startsWith(`${root}${sep}`)) {
      throw new Error(`Cargo output must be inside this checkout: ${resolvedPath}`);
    }
    return resolvedPath;
  };
  const { target_directory: target, build_directory: build } = JSON.parse(metadata.stdout);
  requireApfs(root);
  env.CARGO_TARGET_DIR = outputDirectory(target);
  env.CARGO_BUILD_BUILD_DIR = build === target ? env.CARGO_TARGET_DIR : outputDirectory(build);
}

if (args[0] === "dev" && !env.OLEAFLY_DATA_DIR) {
  env.OLEAFLY_DATA_DIR = join(homedir(), ".oleafly-dev");
  process.stderr.write(`Oleafly dev library: ${env.OLEAFLY_DATA_DIR}\n`);
}
if (args[0] === "dev") env.OLEAFLY_ACCEPTANCE_DISABLE_RESEARCH_BUDGET_STOP ??= "1";

const workbenchPython = join(
  root,
  "services",
  "research-workbench",
  ".venv",
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
);
if (args[0] === "dev" && !env.OLEAFLY_WORKBENCH_PYTHON && existsSync(workbenchPython)) {
  env.OLEAFLY_WORKBENCH_PYTHON = workbenchPython;
}
const tauriCli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const child = spawn(process.execPath, [tauriCli, ...args], {
  cwd: root,
  env,
  stdio: "inherit",
});

child.on("error", (error) => {
  process.stderr.write(`Could not start the Tauri CLI: ${error.message}\n`);
  process.exitCode = 1;
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exitCode = code ?? 1;
});
