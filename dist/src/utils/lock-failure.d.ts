/**
 * 将锁竞争/锁超时类技术错误转换为统一的用户提示。
 *
 * 这里只识别错误，不负责重试、释放锁或重启环境；调用方仅在错误输出路径使用，
 * 避免正常回答中提及锁错误名称时被误替换。
 */
export declare const LOCK_FAILURE_REPLY: string;
/**
 * 同时兼容 Error、序列化错误对象、字符串以及 error/cause 嵌套错误。
 * 限深并通过 seen 防止异常对象形成循环引用。
 */
export declare function isLockFailure(input: unknown): boolean;
