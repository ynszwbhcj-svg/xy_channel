// 思考文本分段注册表。
//
// 端侧按 streamingTextId 聚合渲染流式文本段，同一 id 的内容放在一起展示。
// SDK onReasoningStream 推送的是思考块级全量快照（append:false 语义），
// 跨分段边界（工具调用/返回，streamingTextId 轮换）续流时，快照仍包含
// 边界前已以旧 id 下发的文本 —— 直接转发会让前段文本在新 id 下重复展示。
// 因此按 taskId 维护思考分段状态：
//   - cutBase：分段基线，即旧 id 段已闭合的文本前缀。分段边界处锁存
//     （cutReasoningSegment；工具边界无条件拆分并锁存，每个独立思考段
//     都是独立 id，见 conversation-manager.rotateStreamingTextSegment），
//     后续快照先剥离该前缀，只下发边界后增量段；
//   - blocks：同一 id 段内的累计下发。快照剥离基线后与已下发内容不连续时
//     （SDK 块级快照/重试/兜底提取器差异）追加为新块而不是整段覆盖 ——
//     同 id 下 append:false 替换渲染时旧块内容不丢失（累计规则见
//     noteReasoningSnapshot）；
//   - open：当前在役 id 下是否有未闭合的思考流块（已下发思考帧且尚未发出
//     该段的 lastChunk=true 帧）。onReasoningStream 置位；思考块结束标记帧
//     （onReasoningEnd）与分段边界收尾帧（rotateStreamingTextSegment）
//     的决策点复位；
//   - lastSegment：最近一次应下发的段文本（blocks 累计结果），供思考块
//     结束标记帧 / 分段边界收尾帧携带完整段文本。
// turn 结束（final 帧发出）或会话销毁时释放，与 streamingTextId 同生命周期。
//
// 叶子模块：不依赖 conversation/dispatch 层，formatter / conversation-manager /
// reply-dispatcher 均可安全 import（避免循环依赖）。

import { getCurrentStatusCardSeq } from "./status-card-seq.js";

interface ReasoningSegmentState {
  /** SDK 思考块最近一次全量快照（原始文本，未剥离分段基线）。 */
  lastFull: string;
  /** 分段基线：旧 id 段已闭合的文本前缀，新 id 的思考帧不得再携带。 */
  cutBase: string;
  /** 最近一次应下发的思考段文本（blocks 累计结果，供收尾帧/结束标记帧携带）。 */
  lastSegment: string;
  /**
   * 当前 id 已下发的思考块列表（累计下发的数据源，lastSegment = blocks.join("\n\n")）。
   * 同一 streamingTextId 段内只增不替：快照相对已下发内容不连续时（SDK 块级
   * 快照/重试/兜底提取器差异）追加为新块，而不是整段覆盖已下发内容 ——
   * 端侧按 append:false 替换渲染时旧块内容不丢失。
   */
  blocks: string[];
  /** 当前在役 id 下是否有未闭合的思考流块。 */
  open: boolean;
  /**
   * 开块时锁存的 taskUniqIndexId（状态卡序号）：思考块首帧到来时捕获，
   * 块内所有帧（过程帧 / lastChunk 收尾帧）与 thinkIndex 记账统一使用该值。
   * 思考流中途下发的状态卡 command 会推高全局计数（status-card-seq），
   * 没有锁存时收尾帧会读到推高后的新值，与过程帧序号劈叉（端侧把同一
   * streamingTextId 段映射到两张卡片）。段闭合后保留至下一段开块时重捕。
   */
  seq?: number;
}

/** 同一 streamingTextId 段内相邻思考块的连接分隔符（与 SDK 多块拼接习惯一致）。 */
const BLOCK_SEPARATOR = "\n\n";

/** taskId → 本 turn 的思考分段状态。 */
const reasoningSegmentByTask = new Map<string, ReasoningSegmentState>();

/**
 * taskId → 当前在役 streamingTextId 段是否为思考段（段类型 latch）。
 * 思考帧 pin 当前 id 时置位（onReasoningStream，含正文→思考切换内部），
 * 正文段轮换（思考→正文切换 / 工具边界分段轮换）时复位；默认 false（正文段）。
 * 解决「正文→思考」方向无切换的漏洞：正文开始后才到达的思考帧（SDK
 * message_end 兜底全量补发 / provider 迟到的第二个思考块）此前会 pin 到
 * 正文 id 上，导致思考与正文共用 streamingTextId。
 */
const currentIdThinkingByTask = new Map<string, boolean>();

/** 标记当前在役 id 段为思考段（思考帧 pin 当前 id 时调用；同步置位防并发重复切换）。 */
export function markCurrentIdThinkingSegment(taskId: string): void {
  currentIdThinkingByTask.set(taskId, true);
}

/** 标记当前在役 id 段为正文段（思考→正文切换 / 工具边界分段轮换后调用）。 */
export function markCurrentIdBodySegment(taskId: string): void {
  currentIdThinkingByTask.set(taskId, false);
}

/** 查询当前在役 id 段是否为思考段（默认 false = 正文段/未知）。 */
export function isCurrentIdThinkingSegment(taskId: string): boolean {
  return currentIdThinkingByTask.get(taskId) === true;
}

/**
 * 记录一帧思考流全量快照，返回当前 id 段应下发的段文本（剥离分段基线后
 * 的增量段，块级累计结果）。段文本非空时刷新 lastSegment、标记当前 id 的
 * 思考流块未闭合，并把段类型 latch 置位为思考段（段文本非空意味着本帧将
 * pin 当前 id 下发）；段文本为空（边界切分后 SDK 重放的旧段内容）时保留
 * 上次段文本，调用方应跳过本次下发。
 *
 * 累计下发规则（同一 streamingTextId 段内只增不替）——快照剥离基线后与
 * 当前 id 已下发内容比对：
 *   - 空累计：直接成为首个块；
 *   - 以累计内容开头（含整个累计前缀）：超集/修正，整体替换累计；
 *   - 等于尾块：重放，无增量保持原样；
 *   - 以尾块开头：尾块续接增长，替换尾块；
 *   - 其余（不连续的新快照：SDK 块级快照 / 重试 / 兜底提取器差异）：追加
 *     为新块，不覆盖已下发内容。
 */
export function noteReasoningSnapshot(taskId: string, fullText: string): string {
  let state = reasoningSegmentByTask.get(taskId);
  if (!state) {
    state = { lastFull: "", cutBase: "", lastSegment: "", blocks: [], open: false };
    reasoningSegmentByTask.set(taskId, state);
  }
  state.lastFull = fullText;
  let segment: string;
  if (fullText.startsWith(state.cutBase)) {
    segment = fullText.slice(state.cutBase.length);
  } else {
    // 快照不再以基线开头 → SDK 侧新思考块：基线复位（累计由下方块列表收口）
    state.cutBase = "";
    segment = fullText;
  }
  if (segment.length > 0) {
    const accumulated = state.blocks.join(BLOCK_SEPARATOR);
    const lastBlock = state.blocks[state.blocks.length - 1] ?? "";
    if (!accumulated) {
      state.blocks = [segment];
    } else if (segment.startsWith(accumulated)) {
      // 含整个累计前缀的快照（累计快照增长/超集修正）：整体替换累计
      state.blocks = [segment];
    } else if (segment === lastBlock) {
      // 重放尾块：无增量，保持累计内容不变
    } else if (lastBlock && segment.startsWith(lastBlock)) {
      // 尾块续接增长：替换尾块
      state.blocks[state.blocks.length - 1] = segment;
    } else {
      // 不连续的新内容 → 追加为新块（累计下发，不覆盖已下发内容）
      state.blocks.push(segment);
    }
    segment = state.blocks.join(BLOCK_SEPARATOR);
    state.lastSegment = segment;
    // 新思考块开块（open 由 false 转 true）：锁存当前状态卡序号。
    // 已开块期间的续流快照保持原锁存值，不受中途 command 推高计数影响。
    if (!state.open) {
      state.seq = getCurrentStatusCardSeq(taskId);
    }
    state.open = true;
    // 段类型 latch：本帧将 pin 当前 id 下发 —— 当前 id 段为思考段（思考→
    // 正文切换的门控据此判定；正文→思考切换内部已先行同步置位）
    markCurrentIdThinkingSegment(taskId);
  }
  return segment;
}

/**
 * 读取本 turn 当前思考块锁存的 taskUniqIndexId；未登记（本 turn 尚无思考
 * 内容）时回退实时状态卡序号。思考块的过程帧 / lastChunk 收尾帧 / thinkIndex
 * 记账统一读该值，保证同一块序号一致（见 seq 字段说明）。
 */
export function peekReasoningSegmentSeq(taskId: string): number {
  return reasoningSegmentByTask.get(taskId)?.seq ?? getCurrentStatusCardSeq(taskId);
}

/** 读取最近一次应下发的思考段文本（收尾帧 / 结束标记帧携带）；未登记返回 ""。 */
export function peekReasoningSegmentText(taskId: string): string {
  return reasoningSegmentByTask.get(taskId)?.lastSegment ?? "";
}

/** 查询当前在役 id 下是否有未闭合的思考流块。 */
export function isReasoningSegmentOpen(taskId: string): boolean {
  return reasoningSegmentByTask.get(taskId)?.open ?? false;
}

/**
 * 闭合当前思考流块。在块结束的决策点同步调用（onReasoningEnd /
 * rotateStreamingTextSegment 的思考收尾），不等在途帧 drain，保证不受
 * 出站队列时序影响。
 */
export function closeReasoningSegment(taskId: string): void {
  const state = reasoningSegmentByTask.get(taskId);
  if (state) state.open = false;
}

/**
 * 分段边界锁存基线：已下发的快照全文成为旧 id 段前缀，后续快照只下发
 * 增量段。无论边界处是否发出思考收尾帧都应调用 —— id 即将轮换，新 id 的
 * 思考帧不得再携带边界前文本。累计块列表同时清空（块归属旧 id 段，新 id
 * 从增量重新累计）。lastFull 为空（尚无思考内容）时 no-op。
 */
export function cutReasoningSegment(taskId: string): void {
  const state = reasoningSegmentByTask.get(taskId);
  if (!state || state.lastFull.length === 0) return;
  state.cutBase = state.lastFull;
  state.lastSegment = "";
  state.blocks = [];
}

/** 释放指定 taskId 的思考分段状态（turn 结束 / 会话销毁时调用）。幂等。 */
export function releaseReasoningSegment(taskId: string): void {
  reasoningSegmentByTask.delete(taskId);
  currentIdThinkingByTask.delete(taskId);
}
