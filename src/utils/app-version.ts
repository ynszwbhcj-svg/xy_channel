// 老下发链路判定注册表。
//
// 仅 phone/pad 且 app_ver 不低于 LEGACY_APP_VERSION（11.7.10.212）时走新链路；
// 非 phone/pad（含缺少 device_type）及缺少 app_ver 的 phone/pad 均走老链路，
// 出站帧 isNew=false。
//   - 按 taskId 记录：消息入口（bot.ts）抽取 app_ver/device_type 时标记；
//   - turn 结束（final 帧发出）或会话销毁时释放。
//
// 叶子模块：不依赖 conversation/dispatch 层。

/** 低版本阈值：低于 11.7.10.212 视为低版本。 */
const LEGACY_APP_VERSION = [11, 7, 10, 212] as const;

/** taskId → 是否走老下发链路。 */
const legacyAppVersionByTask = new Map<string, boolean>();

/** 逐段数值比较：appVer 低于阈值返回 true；等于或高于返回 false。 */
export function isBelowLegacyAppVersion(appVer: string): boolean {
  const parts = appVer.split(".").map((s) => Number.parseInt(s, 10));
  for (let i = 0; i < LEGACY_APP_VERSION.length; i++) {
    const v = parts[i];
    const n = v === undefined || Number.isNaN(v) ? 0 : v;
    if (n < LEGACY_APP_VERSION[i]) return true;
    if (n > LEGACY_APP_VERSION[i]) return false;
  }
  return false;
}

/** 消息入口标记本 taskId 的下发链路：仅高版本 phone/pad 走新链路。 */
export function markAppVersion(
  taskId: string,
  appVer: string | null | undefined,
  deviceType?: string,
): void {
  if ((deviceType !== "phone" && deviceType !== "pad") || !appVer) {
    legacyAppVersionByTask.set(taskId, true);
    return;
  }
  legacyAppVersionByTask.set(taskId, isBelowLegacyAppVersion(appVer));
}

/** 查询指定 taskId 是否走老下发链路（默认 false）。 */
export function isLegacyAppVersion(taskId: string): boolean {
  return legacyAppVersionByTask.get(taskId) === true;
}

/** 释放指定 taskId 的版本标记（turn 结束 / 会话销毁时调用）。幂等。 */
export function releaseAppVersion(taskId: string): void {
  legacyAppVersionByTask.delete(taskId);
}
