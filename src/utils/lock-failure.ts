/**
 * 将锁竞争/锁超时类技术错误转换为统一的用户提示。
 *
 * 这里只识别错误，不负责重试、释放锁或重启环境；调用方仅在错误输出路径使用，
 * 避免正常回答中提及锁错误名称时被误替换。
 */
export const LOCK_FAILURE_REPLY =
  "当前环境暂时繁忙，本次请求未能完成。\n" +
  "请等待片刻后重试；若多次重试仍失败，可点击" +
  "[重启环境](superlink://vassistant?startmode=rebootClawEnv)。\n" +
  "重启会中断正在执行的任务，请确认后再操作。";

const LOCK_ERROR_NAME_RE =
  /\b(?:SessionWriteLockTimeoutError|SessionWriteLockStaleError|[A-Za-z]*LockTimeoutError|[A-Za-z]*LockError)\b/;
const LOCK_ERROR_CODE_RE =
  /\b(?:OPENCLAW_SESSION_WRITE_LOCK_TIMEOUT|OPENCLAW_SESSION_WRITE_LOCK_STALE|ELOCKED|SQLITE_BUSY|SQLITE_LOCKED|file_lock_timeout|file_lock_stale)\b/i;
const LOCK_ERROR_MESSAGE_RES = [
  /\bsession file locked\b/i,
  /\bsession file lock stale\b/i,
  /\block(?: acquisition)?(?: timed out| timeout)\b/i,
  /\block acquisition failed\b/i,
  /\b(?:failed|unable|could not|cannot) to acquire (?:the )?lock\b/i,
  /\b(?:failed|unable|could not|cannot) acquire (?:the )?lock\b/i,
  /\bdatabase(?: table)? is locked\b/i,
];

const MAX_ERROR_DEPTH = 4;

function matchesLockFailureText(text: string): boolean {
  return LOCK_ERROR_NAME_RE.test(text) ||
    LOCK_ERROR_CODE_RE.test(text) ||
    LOCK_ERROR_MESSAGE_RES.some((pattern) => pattern.test(text));
}

/**
 * 同时兼容 Error、序列化错误对象、字符串以及 error/cause 嵌套错误。
 * 限深并通过 seen 防止异常对象形成循环引用。
 */
export function isLockFailure(input: unknown): boolean {
  return visit(input, 0, new Set<object>());
}

function visit(input: unknown, depth: number, seen: Set<object>): boolean {
  if (input == null || depth > MAX_ERROR_DEPTH) return false;
  if (typeof input === "string") return matchesLockFailureText(input);
  if (typeof input !== "object") return false;
  if (seen.has(input)) return false;
  seen.add(input);

  const record = input as Record<string, unknown>;
  for (const field of ["name", "code", "message", "errorMessage"] as const) {
    const value = record[field];
    if (typeof value === "string" && matchesLockFailureText(value)) return true;
  }

  for (const field of ["error", "cause"] as const) {
    if (visit(record[field], depth + 1, seen)) return true;
  }
  return false;
}
