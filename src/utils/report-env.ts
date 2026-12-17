// 上报类模块的公共基础设施：.xiaoyienv 凭证读取 + POST JSON。
// 从 work-activity-reporter.ts 抽出：
// 接口地址与凭证全部取自 ~/.openclaw/.xiaoyienv（invoke 同款读取方式、
// 同款键名）——SERVICE_URL + 各模块固定路径；PERSONAL-UID / PERSONAL-API-KEY
// 作 x-uid / x-api-key。

import * as http from "http";
import * as https from "https";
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

/**
 * 读取 .xiaoyienv 中任意键的值（KEY=VALUE 行、# 注释、键名两端空白容忍）。
 * 文件缺失/键缺失/读失败返回 null，绝不抛错。每次现读不缓存。
 * 供 A2A-OUT 日志开关等"读不到即关闭"型的运行时开关使用。
 */
export function readEnvValue(key: string, filePath: string = ENV_FILE_PATH): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const envData = fs.readFileSync(filePath, "utf-8");
    for (const line of envData.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      if (trimmed.substring(0, eqIdx).trim() === key) {
        return trimmed.substring(eqIdx + 1).trim();
      }
    }
    return null;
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
    // 按协议选传输与默认端口：http→80、https→443。此前把 http 模块别名成
    // https 导入且默认端口写死 80——https 地址实际发出的是明文 HTTP：
    // 无显式端口时打到 80（拒绝/400），显式 443 时 TLS 端口收到明文直接重置。
    const isHttps = urlObj.protocol === "https:";
    const transport = isHttps ? https : http;
    const req = transport.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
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
