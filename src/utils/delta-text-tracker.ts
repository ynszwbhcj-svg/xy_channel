// 低版本链路（legacy）增量文本下发跟踪器。
//
// 高版本链路正文/思考帧为 append:false 全量快照（端侧整体替换，含
// canonical 权威补齐）；低版本链路（app_ver < 11.7.10.212，见
// legacy/reply-dispatcher）改为 append:true 增量帧：思考和正文在同一
// turn 内叠加展示 —— 模型回 3 轮时最终文本 = A+B+C，每帧只携带相对
// 上一帧的新增部分。本模块按 session 跟踪"已下发文本"，计算下一帧的
// 增量：
//   - 正文（body）：fullText 为"本模型轮累计文本"（不累加模式下跨轮
//     重置，见 conversation/stream-assembler）；不再以已下发文本开头
//     → 判定为新一轮模型回复，基线复位后整段作为增量叠加下发；
//   - 思考（reasoning）：SDK 推送思考块级全量快照，快照延伸部分即增量；
//     新思考块（快照不再延伸已下发内容）整段作为增量叠加；
//   - 终帧增量（computeFinalBodyDelta）单独按"端侧已展示累计正文"对齐
//     canonical：SDK 按 content 块给正文快照时（text/thinking/text 交错，
//     后块从 0 重新累计），流式增量拼接已等于 canonical，但 bodySent 只
//     记最后一块——若用普通延伸判定会把 canonical 整段二次下发（端侧
//     append 叠加显示重复）。
// turn 结束（final 帧发出）/ 任务链清理 / 会话销毁时释放。
//
// 叶子模块：不依赖 conversation/dispatch 层。

interface DeltaTextState {
  /** 正文：本模型轮已下发的累计文本（跨轮边界复位）。 */
  bodySent: string;
  /** 正文：端侧已展示累计文本（本 turn 内所有下发增量的拼接，跨轮不复位）。 */
  bodyAccumulated: string;
  /** 思考：已下发的累计快照（同 turn 内跨思考块叠加）。 */
  reasoningSent: string;
}

/** sessionId → 本会话增量下发状态。 */
const stateBySession = new Map<string, DeltaTextState>();

function getOrCreateState(sessionId: string): DeltaTextState {
  let state = stateBySession.get(sessionId);
  if (!state) {
    state = { bodySent: "", bodyAccumulated: "", reasoningSent: "" };
    stateBySession.set(sessionId, state);
  }
  return state;
}

/**
 * 计算正文增量：fullText 相对已下发内容的新增部分。
 * fullText 延伸已下发内容时增量为延伸段；不再延伸（跨模型轮重置 /
 * canonical 权威改写）时判定新一轮，已下发基线复位，整段作为增量叠加。
 * 下发的增量同时累加进 bodyAccumulated（端侧展示内容，供终帧对齐）。
 */
export function computeBodyDelta(sessionId: string, fullText: string): string {
  const state = getOrCreateState(sessionId);
  if (state.bodySent && fullText.startsWith(state.bodySent)) {
    const delta = fullText.slice(state.bodySent.length);
    state.bodySent = fullText;
    state.bodyAccumulated += delta;
    return delta;
  }
  state.bodySent = fullText;
  state.bodyAccumulated += fullText;
  return fullText;
}

/**
 * 计算终帧正文增量（合并终帧专用）：canonical 对齐端侧已展示内容。
 * SDK 按 content 块给正文快照时（text/thinking/text 交错，后块从 0 重新
 * 累计），流式增量序列拼接 = canonical，但 bodySent 只记最后一块——普通
 * computeBodyDelta 判定不延伸会把 canonical 整段二次下发（端侧 append
 * 叠加显示重复）。本函数按四档对齐：
 *   1. canonical 延伸上一块快照（patched-tail 缺尾补齐）→ 只发尾段；
 *   2. 已展示累计覆盖 canonical（含相等、canonical 截断更短）→ 空载；
 *   3. canonical 延伸已展示累计 → 只发尾段；
 *   4. 均不命中 → 整段（跨轮叠加兜底语义，同 computeBodyDelta 复位分支）。
 */
export function computeFinalBodyDelta(sessionId: string, canonical: string): string {
  const state = getOrCreateState(sessionId);
  if (!canonical) return "";
  if (state.bodySent && canonical.startsWith(state.bodySent)) {
    const delta = canonical.slice(state.bodySent.length);
    state.bodySent = canonical;
    state.bodyAccumulated += delta;
    return delta;
  }
  if (state.bodyAccumulated) {
    if (state.bodyAccumulated.startsWith(canonical)) return "";
    if (canonical.startsWith(state.bodyAccumulated)) {
      const delta = canonical.slice(state.bodyAccumulated.length);
      state.bodyAccumulated = canonical;
      state.bodySent = canonical;
      return delta;
    }
  }
  state.bodyAccumulated += canonical;
  state.bodySent = canonical;
  return canonical;
}

/**
 * 计算思考增量：SDK 思考块全量快照相对已下发快照的延伸部分；
 * 新思考块（快照不再延伸）整段作为增量叠加。
 */
export function computeReasoningDelta(sessionId: string, snapshot: string): string {
  const state = getOrCreateState(sessionId);
  if (state.reasoningSent && snapshot.startsWith(state.reasoningSent)) {
    const delta = snapshot.slice(state.reasoningSent.length);
    state.reasoningSent = snapshot;
    return delta;
  }
  state.reasoningSent = snapshot;
  return snapshot;
}

/** 释放指定会话的增量状态（turn 结束 / 任务链清理 / 会话销毁时调用）。幂等。 */
export function releaseDeltaTextTracker(sessionId: string): void {
  stateBySession.delete(sessionId);
}
