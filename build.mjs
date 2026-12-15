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

// ── A2A-OUT 日志开关出厂检查（必须关闭，否则打包失败） ──────────────────
// 开关唯一来源：index.ts 顶层常量 A2A_OUT_LOG_ENABLED，启动时经
// setA2AOutLogEnabled 注入 logger（logger 模块默认值为 true，注入丢失即变开）。
// 历史事故：打点清理的 sed 曾误删注入调用，bundle 默认开启而无人察觉
// （见 5fbe0d2）。因此这里同时校验源码常量与 bundle 注入调用。
// 注意：按打包文档约定，用 node 读文件字符串校验，不用 findstr/grep。
const indexSrc = readFileSync(path.join(root, "index.ts"), "utf8");
const indexBundle = readFileSync(path.join(dist, "index.js"), "utf8");

const srcMatch = indexSrc.match(/const\s+A2A_OUT_LOG_ENABLED\s*=\s*(true|false)/);
if (!srcMatch) {
  console.error("[build] 校验失败：index.ts 中未找到 A2A_OUT_LOG_ENABLED 常量定义");
  process.exit(1);
}
if (srcMatch[1] !== "false") {
  console.error(`[build] 校验失败：A2A-OUT 日志开关必须为关闭状态，当前 index.ts 中 A2A_OUT_LOG_ENABLED = ${srcMatch[1]}`);
  process.exit(1);
}
if (!indexBundle.includes("setA2AOutLogEnabled")) {
  console.error("[build] 校验失败：dist/index.js 缺少 setA2AOutLogEnabled 注入调用（bundle 内 logger 默认开启，开关等于没关）");
  process.exit(1);
}
if (/A2A_OUT_LOG_ENABLED\s*=\s*true/.test(indexBundle) || indexBundle.includes("setA2AOutLogEnabled(true)")) {
  console.error("[build] 校验失败：dist/index.js 中 A2A-OUT 开关为开启状态");
  process.exit(1);
}
console.log("[build] A2A-OUT 日志开关校验通过：关闭");
