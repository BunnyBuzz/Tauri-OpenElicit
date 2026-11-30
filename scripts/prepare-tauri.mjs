// Stage the Node runtime that ships inside the Tauri bundle.
//
// Tauri resources (see src-tauri/tauri.conf.json) point at .tauri-runtime/:
//   backend/      the sidecar entry point and RAG engine (plain CommonJS)
//   node_modules/ production dependencies only, pruned to the target platform
//
// The Node executable itself is placed in src-tauri/binaries and declared as
// a Tauri externalBin, so the installer marks it executable and Tauri strips
// the target triple from the installed filename.
//
// Usage:
//   node scripts/prepare-tauri.mjs --dev    quick: node binary + dir stubs
//   node scripts/prepare-tauri.mjs          full: npm ci, prune, copy backend
//
// Cross builds: set TAURI_ENV_TARGET_TRIPLE (Tauri does this for
// beforeBuildCommand) or pass --target <triple>.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stage = path.join(root, ".tauri-runtime");
const binaries = path.join(root, "src-tauri", "binaries");
const PRUNE_VERSION = 3;
const NODE_VERSION = process.env.EXPOZI_NODE_VERSION || "22.23.5";

const argv = process.argv.slice(2);
const dev = argv.includes("--dev");
const targetArg = argv.indexOf("--target");
const requestedTriple =
  (targetArg >= 0 ? argv[targetArg + 1] : undefined) ||
  process.env.TAURI_ENV_TARGET_TRIPLE ||
  process.env.CARGO_BUILD_TARGET ||
  hostTriple();

function hostTriple() {
  const out = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = /^host:\s*(\S+)$/m.exec(out);
  if (!match) throw new Error("could not determine host triple from rustc -vV");
  return match[1];
}

function targetInfo(triple) {
  const isWindows = triple.includes("windows");
  const isDarwin = triple.includes("darwin");
  const isMusl = triple.includes("musl");
  const arch = triple.startsWith("x86_64")
    ? "x64"
    : triple.startsWith("aarch64")
      ? "arm64"
      : triple.startsWith("armv7")
        ? "armv7l"
        : null;
  if (!arch) throw new Error(`unsupported target architecture: ${triple}`);
  return {
    triple,
    os: isWindows ? "win32" : isDarwin ? "darwin" : "linux",
    arch,
    isWindows,
    isDarwin,
    isMusl,
    nodeArch: arch,
    libc: isWindows || isDarwin ? null : isMusl ? "musl" : "glibc",
  };
}

const target = targetInfo(requestedTriple);

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function fileHash(file) {
  return sha256(fs.readFileSync(file));
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) {
    throw new Error(`download ${url}: HTTP ${res.status}`);
  }
  const total = Number(res.headers.get("content-length") || 0);
  let seen = 0;
  const body = Readable.fromWeb(res.body);
  body.on("data", (chunk) => {
    seen += chunk.length;
    if (total) {
      const pct = Math.round((seen / total) * 100);
      process.stdout.write(`\r  ${path.basename(dest)} ${pct}%`);
    }
  });
  await pipeline(body, fs.createWriteStream(dest));
  if (total) process.stdout.write("\n");
}

async function ensureNodeBinary() {
  fs.mkdirSync(binaries, { recursive: true });
  const suffix = target.isWindows ? ".exe" : "";
  const dest = path.join(binaries, `node-${target.triple}${suffix}`);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1_000_000) {
    console.log(`[prepare] node runtime present: ${path.relative(root, dest)}`);
    return dest;
  }

  const version = `v${NODE_VERSION}`;
  const base = `https://nodejs.org/dist/${version}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "expozi-node-"));
  try {
    if (target.isWindows) {
      // Windows ships a standalone node.exe, no archive needed.
      const url = `${base}/win-${target.nodeArch}/node.exe`;
      console.log(`[prepare] downloading ${url}`);
      await download(url, dest);
    } else {
      const platform = target.isDarwin ? "darwin" : "linux";
      const ext = target.isDarwin ? "tar.gz" : "tar.xz";
      const url = `${base}/node-${version}-${platform}-${target.nodeArch}.${ext}`;
      const archive = path.join(tmp, `node.${ext}`);
      console.log(`[prepare] downloading ${url}`);
      await download(url, archive);
      execFileSync("tar", ["-xf", archive, "-C", tmp], { stdio: "inherit" });
      const dir = fs.readdirSync(tmp).find((name) => name.startsWith(`node-${version}-`));
      if (!dir) throw new Error(`unexpected archive layout in ${url}`);
      fs.copyFileSync(path.join(tmp, dir, "bin", "node"), dest);
    }
    fs.chmodSync(dest, 0o755);
    if (target.triple === hostTriple()) {
      const out = execFileSync(dest, ["--version"], { encoding: "utf8" }).trim();
      console.log(`[prepare] node runtime ${out} -> ${path.relative(root, dest)}`);
    } else {
      console.log(`[prepare] node runtime for ${target.triple} -> ${path.relative(root, dest)}`);
    }
    return dest;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function pruneRuntime() {
  const nm = path.join(stage, "node_modules");
  if (!fs.existsSync(nm)) throw new Error("staged node_modules is missing");
  const rm = (rel) => fs.rmSync(path.join(nm, rel), { recursive: true, force: true });

  // Only the CPU build for the target platform is shipped. node-llama-cpp
  // falls back to it when CUDA/Vulkan packages are absent.
  const keep = {
    "linux-x64": "linux-x64",
    "linux-arm64": "linux-arm64",
    "linux-armv7l": "linux-armv7l",
    "darwin-x64": "mac-x64",
    "darwin-arm64": "mac-arm64-metal",
    "win32-x64": "win-x64",
    "win32-arm64": "win-arm64",
  }[`${target.os}-${target.arch}`];
  const llamaRoot = path.join(nm, "@node-llama-cpp");
  if (fs.existsSync(llamaRoot)) {
    for (const entry of fs.readdirSync(llamaRoot)) {
      if (entry !== keep) rm(path.join("@node-llama-cpp", entry));
    }
    if (!keep || !fs.existsSync(path.join(llamaRoot, keep))) {
      throw new Error(`node-llama-cpp has no prebuilt binary for ${target.os}-${target.arch}`);
    }
  }
  rm("node-llama-cpp/llama/gitRelease.bundle");

  // onnxruntime-node bundles every OS/arch plus CUDA and TensorRT providers.
  // Keep only the core CPU runtime for the target.
  const onnxRoots = [
    path.join(nm, "@huggingface", "transformers", "node_modules", "onnxruntime-node"),
    path.join(nm, "onnxruntime-node"),
  ];
  for (const onnx of onnxRoots) {
    const napi = path.join(onnx, "bin", "napi-v6");
    if (!fs.existsSync(napi)) continue;
    for (const entry of fs.readdirSync(napi)) {
      if (entry !== target.os) fs.rmSync(path.join(napi, entry), { recursive: true, force: true });
    }
    const osDir = path.join(napi, target.os);
    if (fs.existsSync(osDir)) {
      for (const entry of fs.readdirSync(osDir)) {
        if (entry !== target.arch) fs.rmSync(path.join(osDir, entry), { recursive: true, force: true });
      }
      const archDir = path.join(osDir, target.arch);
      if (fs.existsSync(archDir)) {
        for (const file of fs.readdirSync(archDir)) {
          if (/providers_(cuda|tensorrt)/i.test(file)) {
            fs.rmSync(path.join(archDir, file), { force: true });
          }
        }
      }
    }
  }

  // The sidecar never imports the React UI or the Tauri JS API.
  for (const pkg of ["react", "react-dom", "lucide-react", "typescript", "@tauri-apps"]) {
    rm(pkg);
  }
  // .bin holds symlinks to executables from removed packages; dangling links
  // make Tauri's resource validation fail.
  rm(".bin");
}

function copyBackend() {
  const dest = path.join(stage, "backend");
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of ["server.cjs", "export.cjs", "fonts", "rag", "tools"]) {
    fs.cpSync(path.join(root, "backend", entry), path.join(dest, entry), {
      recursive: true,
      dereference: true,
    });
  }
}

async function fullPrepare() {
  const stampFile = path.join(stage, ".stamp");
  const packageJson = path.join(root, "package.json");
  const lockFile = path.join(root, "package-lock.json");
  const stamp = sha256(
    [
      PRUNE_VERSION,
      NODE_VERSION,
      target.triple,
      target.libc || "",
      fileHash(packageJson),
      fileHash(lockFile),
    ].join("|"),
  );

  await ensureNodeBinary();

  if (fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8").trim() === stamp) {
    console.log("[prepare] staged runtime is up to date");
    copyBackend();
    return;
  }

  console.log(`[prepare] installing production dependencies for ${target.triple}`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  fs.copyFileSync(packageJson, path.join(stage, "package.json"));
  fs.copyFileSync(lockFile, path.join(stage, "package-lock.json"));

  const env = {
    ...process.env,
    npm_config_os: target.os,
    npm_config_cpu: target.arch,
    npm_config_update_notifier: "false",
  };
  if (target.libc) env.npm_config_libc = target.libc;
  else delete env.npm_config_libc;
  execFileSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: stage, env, stdio: "inherit" },
  );

  pruneRuntime();
  copyBackend();
  fs.writeFileSync(stampFile, stamp + "\n");
  console.log("[prepare] staged runtime ready");
}

function devPrepare() {
  // Resource paths appear in the config in dev too; give Tauri the expected
  // layout without paying for a full npm install.
  for (const dir of [path.join(stage, "backend"), path.join(stage, "node_modules")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.cpSync(path.join(root, "backend", "server.cjs"), path.join(stage, "backend", "server.cjs"));
  fs.writeFileSync(path.join(stage, "node_modules", ".keep"), "");
  return ensureNodeBinary();
}

try {
  if (dev) {
    await devPrepare();
    console.log("[prepare] dev layout ready");
  } else {
    await fullPrepare();
  }
} catch (err) {
  console.error("[prepare] failed:", (err && err.stack) || err);
  process.exit(1);
}
