/**
 * Serial full turns with a barrier that prevents text steer from overtaking a
 * queued image/model-change turn. The initial turn alone does not block steer.
 */
export interface QueuedInboundMessage {
  taskId: string;
  messageId: string;
}

export function createInboundAdmissionQueue() {
  const sessions = new Map<string, { tail: Promise<void>; barriers: number }>();
  const queuedBySession = new Map<string, QueuedInboundMessage[]>();
  return {
    hasQueued: (sessionId: string): boolean => sessions.has(sessionId),
    hasBarrier: (sessionId: string): boolean => (sessions.get(sessionId)?.barriers ?? 0) > 0,
    queuedMessages: (sessionId: string): QueuedInboundMessage[] =>
      [...(queuedBySession.get(sessionId) ?? [])],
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
        if (meta) {
          const list = queuedBySession.get(sessionId);
          if (list) {
            const index = list.indexOf(meta);
            if (index >= 0) list.splice(index, 1);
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
