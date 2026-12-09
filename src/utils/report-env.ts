// 上报类模块的公共基础设施：.xiaoyienv 凭证读取 + POST JSON。
// 从 work-activity-reporter.ts 抽出（session-status-reporter 复用同款约定）：
// 接口地址与凭证全部取自 ~/.openclaw/.xiaoyienv（invoke 同款读取方式、
// 同款键名）——SERVICE_URL + 各模块固定路径；PERSONAL-UID / PERSONAL-API-KEY
// 作 x-uid / x-api-key。

import * as https from "http";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** 环境文件（与 invoke 同一约定）：~/.openclaw/.xiaoyienv，KEY=VALUE 行、# 注释。 */
export const REPORT_ENV_FILE_PATH = path.join(os.homedir(), ".openclaw", ".xiaoyienv");
const ENV_FILE_PATH = REPORT_ENV_FILE_PATH;

/**
 * 从 .xiaoyienv 读上报所需环境配置：
 *   SERVICE_URL       → 接口地址前缀（剥离尾部斜杠）
 *   PERSONAL-UID      → x-uid
 *   PERSONAL-API-KEY  → x-api-key
 * 任一键缺失/读失败返回 null（调用方跳过上报，不抛错）。每次现读不缓存。
 */
export function readReportEnvConfig(): { sourceUrl: string; uid: string; apiKey: string } | null {
  // 测试环境禁发：上报是真实网络旁路，未 mock 本模块的历史用例在配过
  // .xiaoyienv 的开发机/CI 上会发出真实 POST——统一按 env 缺失处理（跳过）。
  if (process.env.VITEST) return null;
  try {
    if (!fs.existsSync(ENV_FILE_PATH)) return null;
    const envData = fs.readFileSync(ENV_FILE_PATH, "utf-8");
    const env: Record<string, string> = {};
    for (const line of envData.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.substring(0, eqIdx).trim();
      if (key === "SERVICE_URL" || key === "PERSONAL-UID" || key === "PERSONAL-API-KEY") {
        env[key] = trimmed.substring(eqIdx + 1).trim();
      }
    }
    const sourceUrl = (env["SERVICE_URL"] ?? "").replace(/\/+$/, "");
    const uid = env["PERSONAL-UID"] ?? "";
    const apiKey = env["PERSONAL-API-KEY"] ?? "";
    if (!sourceUrl || !uid || !apiKey) return null;
    return { sourceUrl, uid, apiKey };
  } catch {
    return null;
  }
}

export interface PostJsonResult {
  status: number;
  body: string;
}

/** POST JSON，收集响应全文，resolve { status, body }；网络/超时错误 reject。 */
export function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs = 10_000,
): Promise<PostJsonResult> {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const req = https.request(
      {
        hostname: urlObj.hostname,
        // 端口按协议取默认值：http→80、https→443。此前固定 443，SERVICE_URL 为
        // 无显式端口的 http 地址时会把明文 HTTP 发到 443，对端直接 400
        port: urlObj.port || 80,
        path: urlObj.pathname + urlObj.search,
        method: "POST",
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf-8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () =>
      req.destroy(new Error(`timeout after ${timeoutMs}ms`)),
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
