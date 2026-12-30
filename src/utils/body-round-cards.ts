// 正文轮次配对状态卡注册表（高版本链路）。
//
// 每一轮正文（一个正文文本消息）配一对状态卡：
//   - open 卡：正文首帧下发之前发出（text="生成回复"，isFinal=false），
//     认领一个新展示槽位（claimStatusCardSeqForBodyRound），本轮正文帧落在
//     同一槽位；thinkIndex 携带本 turn 已闭合思考块的槽位快照（端侧据此
//     折叠已发送的思考块）；
//   - close 卡：本轮正文结束、下一轮正文开始之后（下一轮正文帧入队之前）
//     发出（text="生成回复已完成"，isFinal=true），taskUniqIndexId 复用
//     open 卡的槽位，thinkIndex=[已闭合思考块槽位..., 完成轮正文的槽位]
//     （端侧一并折叠思考块与该轮正文）；最后一轮正文没有"下一轮"，close
//     卡由 turn 终态序列补发 —— thinkIndex 增量迁移 open 卡携带的已闭合
//     思考块快照（peek 为累计快照，天然包含 open 时值）+ open 后增量闭合
//     的思考块，不携带本完成轮正文槽位（最后一轮正文保持展开）。
//
// 本模块只维护记账状态：已闭合思考块槽位列表（open 卡 thinkIndex 数据源）
// 与当前未闭合正文轮次的 open 卡槽位（close 卡复用）。下发逻辑见
// conversation-manager.maybeEnqueueBodyRoundStartCards / 终态序列。
// turn 结束（final 帧发出）或会话销毁时释放。
//
// 叶子模块：不依赖 conversation/dispatch 层。

interface BodyRoundCardsState {
  /** 本 turn 已闭合思考块的展示槽位（字符串化，保序去重）。 */
  reasoningSlots: string[];
  /** 当前未闭合正文轮次的 open 卡槽位；无未闭合轮次为 undefined。 */
  openRoundCardIndex?: number;
  /** 工具卡捎带队列：已闭合思考块条目（闭合顺序，去重；详见下方捎带节注释）。 */
  carryQueue: ToolCarryEntry[];
}

/** taskId → 本 turn 的正文轮次卡片状态。 */
const stateByTask = new Map<string, BodyRoundCardsState>();

function getOrCreateState(taskId: string): BodyRoundCardsState {
  let state = stateByTask.get(taskId);
  if (!state) {
    state = { reasoningSlots: [], carryQueue: [] };
    stateByTask.set(taskId, state);
  }
  return state;
}

/**
 * 记录一个闭合思考块的展示槽位：在思考块结束的决策点同步调用
 * （onReasoningEnd / 分段边界思考收尾 / 思考→正文切换收尾），
 * 取思考块开块时锁存的序号。同一值重复出现时只保留一个（同 seq 即同一块）。
 */
export function markReasoningBlockClosed(taskId: string, taskUniqIndexId: number): void {
  const state = getOrCreateState(taskId);
  const value = String(taskUniqIndexId);
  if (!state.reasoningSlots.includes(value)) {
    state.reasoningSlots.push(value);
  }
}

/** 读取本 turn 已闭合思考块的槽位快照（open 卡 thinkIndex 组装用，不清除）。 */
export function peekClosedReasoningSlots(taskId: string): string[] {
  return [...(stateByTask.get(taskId)?.reasoningSlots ?? [])];
}

/** 登记新一轮正文的 open 卡槽位（open 卡入队时调用）。 */
export function openBodyRound(taskId: string, cardIndex: number): void {
  getOrCreateState(taskId).openRoundCardIndex = cardIndex;
}

/** 取出并清除当前未闭合正文轮次的 open 卡槽位（close 卡下发点调用）；无则 undefined。 */
export function takeOpenBodyRoundCardIndex(taskId: string): number | undefined {
  const state = stateByTask.get(taskId);
  const index = state?.openRoundCardIndex;
  if (state) {
    state.openRoundCardIndex = undefined;
  }
  return index;
}

/** 释放指定 taskId 的轮次卡片状态（turn 结束 / 会话销毁时调用）。幂等。 */
export function releaseBodyRoundCards(taskId: string): void {
  stateByTask.delete(taskId);
}

// ── 工具状态卡 thinkIndex 捎带（思考轮次）─────────────────────────
//
// 思考块的 lastChunk 收尾帧发完、且其后有新一轮思考过程帧发出之后，该块
// 进入"可捎带"状态；其后第一张工具状态卡（未显式携带 thinkIndex 的
// sendExecuteStatusCard）携带当前所有可捎带块的 taskUniqIndexId 作为
// thinkIndex，取一次消费一次。与正文轮次配对卡（open/close 卡）的
// thinkIndex 可能重合 —— 刻意不去重：配对卡是轮次语义的权威下发，本捎带
// 是更早触达端侧的折叠提示。
//
// 队列语义（2026-12 起）：登记只入队不覆盖。原单槽覆盖实现中，连续两块
// 闭合时后一次登记会把前一块"已 armed 未消费"的捎带销毁，而工具卡只存在
// 于块间间隙（块内流式期间不发卡），被覆盖的块永远等不到消费点 —— 实测
// 思考→工具交替链上除"上一块"外全部遗漏，只能等正文 open 卡兜底。
//
// 两段确认均按"实际发出"判定（formatter 的 drain 发送点置位），而非决策
// 点/入队点，逐条目独立判定：
//   - closeSent：该块的收尾帧已实际发出（卡不得引用端侧尚未收齐的块）；
//   - armed：该块收尾帧发出后又有新思考过程帧发出（折叠提示落在新内容
//     之后到达端侧，避免块刚闭合、下方尚无新内容时就被折起）。
// 只跟踪思考块：工具状态卡实际只能出现在思考链路（正文产生后工具卡被
// body-text 门控抑制，等不到边界轮换清门控），正文轮次的折叠由 close 卡
// （生成回复已完成）携带，无需工具卡捎带。

/** 工具卡捎带队列条目（单个已闭合思考块）。 */
interface ToolCarryEntry {
  /** 思考块展示槽位（taskUniqIndexId 字符串化）。 */
  slot: string;
  /** 该块 lastChunk 收尾帧已实际发出（formatter drain 发送点置位）。 */
  closeSent: boolean;
  /** 该块收尾帧发出后，又有新一轮思考过程帧实际发出。 */
  armed: boolean;
}

/**
 * 思考块 lastChunk 收尾决策点登记待捎带槽位（onReasoningEnd / 分段边界
 * 思考收尾 / 思考→正文切换收尾）。登记只入队（去重），不覆盖、不重置
 * 已有条目的确认状态 —— 先闭合的块保留其已完成的确认，等后续卡片消费。
 */
export function noteReasoningBlockClosedForToolCarry(taskId: string, taskUniqIndexId: number): void {
  const state = getOrCreateState(taskId);
  const slot = String(taskUniqIndexId);
  if (!state.carryQueue.some((entry) => entry.slot === slot)) {
    state.carryQueue.push({ slot, closeSent: false, armed: false });
  }
}

/**
 * 思考块 lastChunk=true 收尾帧实际发出后调用（formatter drain 发送点）。
 * 收尾帧按登记顺序入队、按序 drain：置位队列中第一个未置位的条目。
 */
export function noteReasoningCloseFrameSentForToolCarry(taskId: string): void {
  const entry = stateByTask.get(taskId)?.carryQueue.find((e) => !e.closeSent);
  if (entry) entry.closeSent = true;
}

/**
 * 新一轮思考过程帧（非收尾）实际发出后调用（formatter drain 发送点）。
 * 过程帧的 drain 时刻晚于此前所有已发出的收尾帧：队列中凡收尾帧已发的
 * 条目均满足"新一轮思考已发出"，一并置位 armed。
 */
export function noteReasoningMessageSentForToolCarry(taskId: string): void {
  const queue = stateByTask.get(taskId)?.carryQueue;
  if (!queue) return;
  for (const entry of queue) {
    if (entry.closeSent) entry.armed = true;
  }
}

/**
 * 读取并消费工具状态卡待捎带的 thinkIndex：返回队列中所有【收尾帧已发出
 * 且新一轮思考消息已发出】的槽位（按数值升序，即时间序），无就绪条目
 * 返回 undefined；返回后即从队列移除，后续卡片不再重复携带（未就绪条目
 * 留存，待其两段确认完成后由再后的卡片携带）。
 */
export function takeToolCardThinkIndex(taskId: string): string[] | undefined {
  const state = stateByTask.get(taskId);
  if (!state) return undefined;
  const ready = state.carryQueue.filter((e) => e.closeSent && e.armed);
  if (ready.length === 0) return undefined;
  state.carryQueue = state.carryQueue.filter((e) => !(e.closeSent && e.armed));
  return ready.map((e) => e.slot).sort((a, b) => Number(a) - Number(b));
}
