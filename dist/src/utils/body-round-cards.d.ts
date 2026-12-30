/**
 * 记录一个闭合思考块的展示槽位：在思考块结束的决策点同步调用
 * （onReasoningEnd / 分段边界思考收尾 / 思考→正文切换收尾），
 * 取思考块开块时锁存的序号。同一值重复出现时只保留一个（同 seq 即同一块）。
 */
export declare function markReasoningBlockClosed(taskId: string, taskUniqIndexId: number): void;
/** 读取本 turn 已闭合思考块的槽位快照（open 卡 thinkIndex 组装用，不清除）。 */
export declare function peekClosedReasoningSlots(taskId: string): string[];
/** 登记新一轮正文的 open 卡槽位（open 卡入队时调用）。 */
export declare function openBodyRound(taskId: string, cardIndex: number): void;
/** 取出并清除当前未闭合正文轮次的 open 卡槽位（close 卡下发点调用）；无则 undefined。 */
export declare function takeOpenBodyRoundCardIndex(taskId: string): number | undefined;
/** 释放指定 taskId 的轮次卡片状态（turn 结束 / 会话销毁时调用）。幂等。 */
export declare function releaseBodyRoundCards(taskId: string): void;
/**
 * 思考块 lastChunk 收尾决策点登记待捎带槽位（onReasoningEnd / 分段边界
 * 思考收尾 / 思考→正文切换收尾）。登记只入队（去重），不覆盖、不重置
 * 已有条目的确认状态 —— 先闭合的块保留其已完成的确认，等后续卡片消费。
 */
export declare function noteReasoningBlockClosedForToolCarry(taskId: string, taskUniqIndexId: number): void;
/**
 * 思考块 lastChunk=true 收尾帧实际发出后调用（formatter drain 发送点）。
 * 收尾帧按登记顺序入队、按序 drain：置位队列中第一个未置位的条目。
 */
export declare function noteReasoningCloseFrameSentForToolCarry(taskId: string): void;
/**
 * 新一轮思考过程帧（非收尾）实际发出后调用（formatter drain 发送点）。
 * 过程帧的 drain 时刻晚于此前所有已发出的收尾帧：队列中凡收尾帧已发的
 * 条目均满足"新一轮思考已发出"，一并置位 armed。
 */
export declare function noteReasoningMessageSentForToolCarry(taskId: string): void;
/**
 * 读取并消费工具状态卡待捎带的 thinkIndex：返回队列中所有【收尾帧已发出
 * 且新一轮思考消息已发出】的槽位（按数值升序，即时间序），无就绪条目
 * 返回 undefined；返回后即从队列移除，后续卡片不再重复携带（未就绪条目
 * 留存，待其两段确认完成后由再后的卡片携带）。
 */
export declare function takeToolCardThinkIndex(taskId: string): string[] | undefined;
