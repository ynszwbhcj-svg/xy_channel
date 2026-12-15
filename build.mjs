import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const command = process.argv[2] ?? "build";

if (command !== "build") {
  console.error(`Unknown command: ${command}`);
  process.exit(1);
}

// 出包强制检查：A2A-OUT 出站帧日志不允许硬编码强制开启——index.ts 的
// A2A_OUT_LOG_ENABLED 必须经 .xiaoyienv 动态读取（默认关）。出现字面量
// = true，或读取链路（readA2AOutLogEnabledFromEnv）被移除/改名时拒绝打包。
const indexSource = readFileSync(path.join(root, "index.ts"), "utf8");
if (/const\s+A2A_OUT_LOG_ENABLED\s*=\s*true\b/.test(indexSource)) {
  console.error("[build] A2A_OUT_LOG_ENABLED 被硬编码为 true：出包必须默认关闭 A2A-OUT 日志（运行时如需开启请配置 ~/.openclaw/.xiaoyienv 的 A2A_OUT_LOG_ENABLED=true）。");
  process.exit(1);
}
if (!/A2A_OUT_LOG_ENABLED\s*=\s*readA2AOutLogEnabledFromEnv\(\)/.test(indexSource)) {
  console.error("[build] 未找到 A2A_OUT_LOG_ENABLED 的 .xiaoyienv 动态读取链路（readA2AOutLogEnabledFromEnv），拒绝打包。");
  process.exit(1);
}
console.log("[build] A2A-OUT 日志开关检查通过（.xiaoyienv 动态读取，默认关）");

rmSync(dist, { recursive: true, force: true });

await build({
  entryPoints: {
    index: path.join(root, "index.ts"),
    "provider-discovery": path.join(root, "provider-discovery.ts"),
  },
  outdir: dist,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "es2022",
  external: ["openclaw", "openclaw/*"],
  banner: {
    js: 'import { createRequire as __xyCreateRequire } from "node:module"; const require = __xyCreateRequire(import.meta.url);',
  },
  logLevel: "info",
});

const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
const declarationBuild = spawnSync(
  process.execPath,
  [tsc, "--project", path.join(root, "tsconfig.json"), "--emitDeclarationOnly"],
  { cwd: root, stdio: "inherit" },
);

if (declarationBuild.status !== 0) {
  process.exit(declarationBuild.status ?? 1);
}

for (const directory of ["safe_exec", "script"]) {
  const source = path.join(root, directory);
  if (existsSync(source)) {
    cpSync(source, path.join(dist, directory), { recursive: true, force: true });
  }
}
