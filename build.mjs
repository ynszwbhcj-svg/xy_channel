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

// ── A2A-OUT 日志开关出厂检查（默认关闭语义必须成立，否则打包失败） ──────
// 开关契约：index.ts 启动时读取 ~/.openclaw/.xiaoyienv 的 A2A_OUT_LOG_ENABLED
// 配置项，经 setA2AOutLogEnabled 注入 logger；读不到/为 false 一律关闭，
// logger 模块默认值也是 false。历史事故：打点清理的 sed 曾误删注入调用，
// bundle 默认开启而无人察觉（见 5fbe0d2），因此源码与产物双向校验。
// 注意：按打包文档约定，用 node 读文件字符串校验，不用 findstr/grep。
const indexSrc = readFileSync(path.join(root, "index.ts"), "utf8");
const indexBundle = readFileSync(path.join(dist, "index.js"), "utf8");

if (!indexSrc.includes('readEnvValue("A2A_OUT_LOG_ENABLED"')) {
  console.error("[build] 校验失败：index.ts 未从 .xiaoyienv 读取 A2A_OUT_LOG_ENABLED 配置项");
  process.exit(1);
}
if (/A2A_OUT_LOG_ENABLED\s*=\s*true/.test(indexSrc)) {
  console.error("[build] 校验失败：index.ts 中 A2A_OUT_LOG_ENABLED 被写死为 true（开关必须为读不到即关闭语义）");
  process.exit(1);
}
if (!indexSrc.includes("setA2AOutLogEnabled(")) {
  console.error("[build] 校验失败：index.ts 缺少 setA2AOutLogEnabled 注入调用");
  process.exit(1);
}
if (!indexBundle.includes("setA2AOutLogEnabled")) {
  console.error("[build] 校验失败：dist/index.js 缺少 setA2AOutLogEnabled 注入调用");
  process.exit(1);
}
if (/A2A_OUT_LOG_ENABLED\s*=\s*true/.test(indexBundle) || indexBundle.includes("setA2AOutLogEnabled(true)")) {
  console.error("[build] 校验失败：dist/index.js 中 A2A-OUT 开关为开启状态");
  process.exit(1);
}
if (!indexBundle.includes("a2aOutLogEnabled = false")) {
  console.error("[build] 校验失败：dist/index.js 中 logger 的 a2aOutLogEnabled 默认值不是 false（必须默认关闭）");
  process.exit(1);
}
console.log("[build] A2A-OUT 日志开关校验通过：读 .xiaoyienv 配置，默认关闭");
