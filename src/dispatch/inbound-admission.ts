/**
 * Serial full turns with a barrier that prevents text steer from overtaking a
 * queued image/model-change turn. At most one user turn waits behind the active
 * turn; a newer user turn evicts the older waiting turn. Control messages (for
 * example clearContext) remain ordered and are not evicted.
 */

export interface InboundTurnEviction {
  /** A2A task id used to match a tasks/cancel received while queued. */
  taskId?: string;
  /** Called once when this waiting turn is evicted without a matching cancel. */
  onEvict?: () => void;
}

type InboundEntry = {
  task: () => Promise<void>;
  barrier: boolean;
  turn?: InboundTurnEviction;
  cancelReceived: boolean;
  settled: boolean;
  resolve: () => void;
  reject: (reason: unknown) => void;
};

type InboundSessionState = {
  current?: InboundEntry;
  pending: InboundEntry[];
  barriers: number;
};

export function createInboundAdmissionQueue() {
  const sessions = new Map<string, InboundSessionState>();

  const pump = (sessionId: string, state: InboundSessionState): void => {
    if (state.current) return;
    const entry = state.pending.shift();
    if (!entry) {
      if (sessions.get(sessionId) === state) sessions.delete(sessionId);
      return;
    }
    state.current = entry;
    void Promise.resolve().then(entry.task).then(
      () => finish("resolve"),
      (reason: unknown) => finish("reject", reason),
    );

    function finish(kind: "resolve" | "reject", reason?: unknown): void {
      if (entry.settled) return;
      entry.settled = true;
      if (entry.barrier) state.barriers--;
      if (state.current === entry) state.current = undefined;
      if (kind === "resolve") entry.resolve();
      else entry.reject(reason);
      if (sessions.get(sessionId) === state) pump(sessionId, state);
    }
  };

  const evict = (state: InboundSessionState, entry: InboundEntry): void => {
    if (entry.settled) return;
    entry.settled = true;
    state.pending = state.pending.filter((candidate) => candidate !== entry);
    if (entry.barrier) state.barriers--;
    entry.resolve();
    if (!entry.cancelReceived) entry.turn?.onEvict?.();
  };

  return {
    hasQueued: (sessionId: string): boolean => sessions.has(sessionId),
    hasBarrier: (sessionId: string): boolean => (sessions.get(sessionId)?.barriers ?? 0) > 0,
    /** Mark the exact queued/in-flight user turn targeted by tasks/cancel. */
    markCanceled(sessionId: string, taskId: string): void {
      const state = sessions.get(sessionId);
      if (!state) return;
      for (const entry of [state.current, ...state.pending]) {
        if (entry?.turn?.taskId === taskId) entry.cancelReceived = true;
      }
    },
    enqueue(
      sessionId: string,
      task: () => Promise<void>,
      barrier = false,
      turn?: InboundTurnEviction,
    ): Promise<void> {
      let state = sessions.get(sessionId);
      if (!state) {
        state = { pending: [], barriers: 0 };
        sessions.set(sessionId, state);
      }
      const owner = state;

      // Only user turns participate in cap=1 eviction. Control messages keep
      // their FIFO position so a later query cannot bypass a queued reset.
      if (turn) {
        for (const entry of [...owner.pending]) {
          if (entry.turn) evict(owner, entry);
        }
      }

      let resolve!: () => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      const entry: InboundEntry = {
        task,
        barrier,
        turn,
        cancelReceived: false,
        settled: false,
        resolve,
        reject,
      };
      if (barrier) owner.barriers++;
      owner.pending.push(entry);
      pump(sessionId, owner);
      return promise;
    },
    clear: () => {
      for (const state of sessions.values()) {
        for (const entry of state.pending) {
          if (entry.settled) continue;
          entry.settled = true;
          if (entry.barrier) state.barriers--;
          entry.resolve();
        }
        state.pending = [];
      }
      sessions.clear();
    },
  };
}
