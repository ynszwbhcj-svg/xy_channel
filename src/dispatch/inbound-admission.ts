/**
 * Serial full turns with a barrier that prevents text steer from overtaking a
 * queued image/model-change turn. The initial turn alone does not block steer.
 */

/** 排队中消息的 A2A 身份与下发链路（入队保活帧用）。 */
export interface QueuedInboundMessage {
  taskId: string;
  messageId: string;
  /** 该消息自身的下发链路判定（与 bot.ts markAppVersion/isLegacyAppVersion 同口径）；
   *  缺省按新链路处理（与 isLegacyAppVersion 默认 false 一致）。 */
  isLegacy?: boolean;
}

export function createInboundAdmissionQueue() {
  const sessions = new Map<string, { tail: Promise<void>; barriers: number }>();
  /** sessionId → 仍在排队、尚未开始执行的消息（任务开始执行即出队）。 */
  const queuedBySession = new Map<string, QueuedInboundMessage[]>();
  return {
    hasQueued: (sessionId: string): boolean => sessions.has(sessionId),
    hasBarrier: (sessionId: string): boolean => (sessions.get(sessionId)?.barriers ?? 0) > 0,
    /**
     * 该 session 仍在排队等待的消息快照（FIFO 顺序；已开始执行的不在列）。
     * 用于新消息入队时对排队中的消息遍历补发保活帧（见 monitor.ts）。
     */
    queuedMessages: (sessionId: string): QueuedInboundMessage[] =>
      [...(queuedBySession.get(sessionId) ?? [])],
    /**
     * 按 taskId 移除仍在排队的消息 meta（挤占/取消场景：任务已补空 final 或
     * cancel 响应，不再参与 30s 排队保活）。无匹配返回 false。
     */
    removeQueuedMessage: (sessionId: string, taskId: string): boolean => {
      const list = queuedBySession.get(sessionId);
      if (!list) return false;
      const index = list.findIndex((entry) => entry.taskId === taskId);
      if (index < 0) return false;
      list.splice(index, 1);
      if (list.length === 0) queuedBySession.delete(sessionId);
      return true;
    },
    enqueue(
      sessionId: string,
      task: () => Promise<void>,
      barrier = false,
      meta?: QueuedInboundMessage,
    ): Promise<void> {
      let state = sessions.get(sessionId);
      if (!state) {
        state = { tail: Promise.resolve(), barriers: 0 };
        sessions.set(sessionId, state);
      }
      const owner = state;
      if (barrier) owner.barriers++;
      if (meta) {
        const list = queuedBySession.get(sessionId) ?? [];
        list.push(meta);
        queuedBySession.set(sessionId, list);
      }
      const run = async () => {
        // 任务开始执行即视为出队：此后保活由派发链路自身承担
        // （起始卡 / steer 等待保活 / 30s 保活卡心跳）。
        if (meta) {
          const list = queuedBySession.get(sessionId);
          if (list) {
            const idx = list.indexOf(meta);
            if (idx >= 0) list.splice(idx, 1);
            if (list.length === 0) queuedBySession.delete(sessionId);
          }
        }
        await task();
      };
      const next = owner.tail.then(run, run);
      owner.tail = next;
      const settled = () => {
        if (barrier) owner.barriers--;
        if (sessions.get(sessionId) === owner && owner.tail === next) sessions.delete(sessionId);
      };
      void next.then(settled, settled);
      return next;
    },
    clear: () => {
      sessions.clear();
      queuedBySession.clear();
    },
  };
}
