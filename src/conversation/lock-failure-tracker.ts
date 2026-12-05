/**
 * OpenClaw lifecycle 锁错误 → 当前 A2A turn 的桥接状态。
 *
 * OpenClaw 在 agent 运行失败时先发 lifecycle error，再向外抛出；这里仅记录
 * 已绑定 A2A 会话的锁错误，真正的响应仍由该 turn 的 onIdle 失败终帧发送，
 * 避免事件回调与正常收尾各发一次终帧。
 */
import { isLockFailure } from "../utils/lock-failure.js";
import { resolveBySessionKey } from "./conversation-manager.js";

const pendingSessionKeys = new Set<string>();

/**
 * 记录 lifecycle 中的锁错误。非 lifecycle error、无活跃 A2A 绑定、非锁错误均忽略。
 * 返回 true 表示当前 A2A 会话已登记一条待消费锁错误。
 */
export function noteLockFailureLifecycleEvent(event: unknown): boolean {
  const evt = event as {
    stream?: unknown;
    sessionKey?: unknown;
    data?: { phase?: unknown; error?: unknown };
  };
  if (evt?.stream !== "lifecycle" || evt.data?.phase !== "error") return false;
  const sessionKey = typeof evt.sessionKey === "string" ? evt.sessionKey.trim() : "";
  if (!sessionKey || !resolveBySessionKey(sessionKey) || !isLockFailure(evt.data.error)) return false;
  pendingSessionKeys.add(sessionKey);
  return true;
}

/** 当前 turn 收尾时消费一次；重复 onIdle 不得重复命中同一事件。 */
export function consumePendingLockFailure(sessionKey?: string): boolean {
  if (!sessionKey) return false;
  return pendingSessionKeys.delete(sessionKey);
}

/** 新 turn 或已结束 turn 清理旧事件，防止错误跨 turn 漂移。 */
export function clearPendingLockFailure(sessionKey?: string): void {
  if (sessionKey) pendingSessionKeys.delete(sessionKey);
}
