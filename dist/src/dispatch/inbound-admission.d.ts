/**
 * Serial admission with an optional barrier for work that needs a full turn.
 * The initial full turn alone does not block steer.
 */
export declare function createInboundAdmissionQueue(): {
    hasQueued: (sessionId: string) => boolean;
    hasBarrier: (sessionId: string) => boolean;
    pending: (sessionId: string) => Promise<void> | undefined;
    enqueue(sessionId: string, task: () => Promise<void>, barrier?: boolean): Promise<void>;
    clear: () => void;
};
