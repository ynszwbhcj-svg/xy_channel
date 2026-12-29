// Stream assembler — 对话管理层的流式文本装配器。
//
// 收拢原 reply-dispatcher 闭包中的 prevModelText/currentModelText 拼接逻辑，
// 升级为有序段模型：
//   - model 段：一次模型调用的完整文本（onStreamText 跨调用边界时锁存）
//   - injected 段：工具注入的非模型文本（如 display-a2ui-card 的卡片 DSL）
//
// 设计要点：
//   - 段以 "\n" 连接，轮间换行符天然保留（锁存不带分隔符的 bug 在结构上消除）。
//   - 权威文本修正：openclaw 在 message_end 发出的最终清洗文本不走
//     onPartialReply，流式累计可能缺尾；deliver(kind=final) 提供 canonical
//     文本，finalize() 时以它替换当前轮（或最后一个 model 段）。
//   - 分段边界切分：工具调用边界、streamingTextId 轮换时 cutSegment()
//     清空已装配内容，后续全量帧只携带边界后新段的文本（禁止新 id 叠加
//     旧 id 段内容下发）。
//   - 低版本链路（app_ver < 11.7.10.212，accumulateModelSegments=false）：
//     模型不同轮产生的回复文本不累加 —— 跨调用边界处直接丢弃上一轮文本
//     （历史装配文本在下一轮发送前清空），全量帧/终帧只携带当前轮文本。
//   - 本类是纯逻辑，不做任何发送；发送由调用方经 outbound-queue 完成。

export interface AssemblerSegment {
  kind: "model" | "injected";
  text: string;
}

export interface StreamAssemblerOptions {
  /**
   * 跨模型调用边界是否累加历史轮文本（默认 true）。
   * true：边界处把上一轮完整文本锁存为 model 段，后续全量帧携带全部历史轮
   * 文本；false（低版本链路）：边界处丢弃上一轮文本，下一轮发送的正文只
   * 携带本轮文本。
   */
  accumulateModelSegments?: boolean;
}

export interface FinalizeResult {
  /** 流式与legacy使用的全文本（可能为空字符串 —— 异常路径，调用方回退空帧语义）。 */
  fullText: string;
  /** 高版本append:false终帧文本：仅最后一轮模型文本与injected工具段，不含早前model过程段。 */
  finalText: string;
  /** 最后一轮模型调用的解析文本（canonical 优先），供跨任务结果消息使用。 */
  resolvedLastText: string;
  /** 权威文本与流式累计的对比诊断（无权威文本时为 "no-canonical"）。 */
  diagnostic: "match" | "patched-tail" | "canonical-shorter" | "diverged" | "no-canonical";
}

const SEGMENT_SEPARATOR = "\n";

export class StreamAssembler {
  private segments: AssemblerSegment[] = [];
  /** 当前模型调用的流式累计文本（同一调用内递增）。 */
  private currentModelText = "";
  /** deliver(kind=final) 捕获的权威最终文本（最后一次模型调用的 canonical 文本）。 */
  private canonicalFinalText = "";
  /**
   * 带基线切分的基线前缀：正文段中途切换（正文→思考切换，见
   * conversation-manager.rotateStreamingTextForReasoningStart）时锁存为
   * 切换前的全文本。SDK 全量快照跨切换续流仍含切换前文本，getFullText()
   * 剥离该前缀 —— 新 id 的正文帧只携带增量，不与旧 id 段内容重复叠加。
   * 工具边界切分（cutSegment() 不带参数）不锁存基线：新模型调用的快照
   * 天然不含旧段文本（前缀不匹配时剥离逻辑自动失效）。
   */
  private cutBaseText = "";
  /** 跨模型调用边界是否累加历史轮文本（低版本链路置 false，见 StreamAssemblerOptions）。 */
  private readonly accumulateModelSegments: boolean;

  constructor(options: StreamAssemblerOptions = {}) {
    this.accumulateModelSegments = options.accumulateModelSegments ?? true;
  }

  /**
   * 剥离带基线切分的基线前缀：已锁存段在入库时已剥离（段内文本始终为
   * 增量段语义）；canonical 入库/当前模型文本读出时同样剥离。前缀不匹配
   * （工具边界后新模型调用的新快照）原样返回。
   */
  private stripCutBase(text: string): string {
    if (this.cutBaseText && text.startsWith(this.cutBaseText)) {
      return text.slice(this.cutBaseText.length);
    }
    return text;
  }

  /**
   * onPartialReply 喂入。text 是当前模型调用的累计清洗文本（非增量）。
   * 同一调用内 text 递增；跨调用时 text 刷新（!startsWith），此时把上一个
   * 调用的完整文本锁存为 model 段（不累加模式下直接丢弃 —— 历史装配文本
   * 在下一轮发送前清空，正文只携带本轮文本）。
   */
  onStreamText(text: string): { fullText: string; latched: boolean } {
    let latched = false;
    if (this.currentModelText && !text.startsWith(this.currentModelText)) {
      if (this.accumulateModelSegments) {
        this.segments.push({ kind: "model", text: this.stripCutBase(this.currentModelText) });
      }
      latched = true;
    }
    this.currentModelText = text;
    return { fullText: this.getFullText(), latched };
  }

  /**
   * 工具注入非模型文本（如卡片 DSL）。先锁存当前模型文本（保持相对位置），
   * 再把注入内容作为独立段压入。注入后所有全量帧自然携带该段，
   * 客户端 append:false 整体替换不会抹掉注入内容。
   * 不累加模式：注入前的模型文本属于历史轮，与 onStreamText 边界同语义
   * 直接丢弃；注入段本身保留，后续全量帧（含终帧）继续携带。
   */
  injectArtifact(text: string): string {
    if (this.currentModelText && this.accumulateModelSegments) {
      this.segments.push({ kind: "model", text: this.stripCutBase(this.currentModelText) });
    }
    this.currentModelText = "";
    this.segments.push({ kind: "injected", text });
    return this.getFullText();
  }

  /**
   * deliver(kind=final) 喂入权威文本。调用方必须已排除 compaction 通知和
   * ⚙️ 系统通知（它们不是答案文本）。
   */
  onFinalText(text: string): void {
    this.canonicalFinalText = text;
  }

  /**
   * onIdle 收口：计算终帧全文本。
   * canonical 非空时替换 currentModelText；current 为空（已锁存/无流式）时
   * 替换最后一个 model 段；完全没有 model 内容（ACP 纯 deliver 路径）时
   * fullText 就是 canonical 本身。
   */
  finalize(): FinalizeResult {
    let resolvedLastText = this.currentModelText;
    let diagnostic: FinalizeResult["diagnostic"] = "no-canonical";
    const canonical = this.canonicalFinalText;

    if (canonical) {
      if (canonical === this.currentModelText) {
        diagnostic = "match";
      } else if (canonical.startsWith(this.currentModelText)) {
        diagnostic = "patched-tail";
      } else if (this.currentModelText.startsWith(canonical)) {
        diagnostic = "canonical-shorter";
      } else {
        diagnostic = "diverged";
      }
      resolvedLastText = canonical;

      if (this.currentModelText) {
        // currentModelText 持全量原文，getFullText() 读出时剥离基线
        this.currentModelText = canonical;
      } else {
        // current 已锁存或从未流式：替换最后一个 model 段；无 model 段则
        // canonical 自成一段（ACP 纯 deliver 路径）。段内文本保持增量段
        // 语义（入库前剥离基线），与锁存段一致。
        const strippedCanonical = this.stripCutBase(canonical);
        for (let i = this.segments.length - 1; i >= 0; i--) {
          if (this.segments[i].kind === "model") {
            this.segments[i] = { kind: "model", text: strippedCanonical };
            return {
              fullText: this.getFullText(),
              finalText: this.getFinalText(),
              resolvedLastText,
              diagnostic,
            };
          }
        }
        this.segments.push({ kind: "model", text: strippedCanonical });
      }
    }

    return {
      fullText: this.getFullText(),
      finalText: this.getFinalText(),
      resolvedLastText,
      diagnostic,
    };
  }

  /** 全文本：已锁存段以 "\n" 连接，再接当前模型文本（读出时剥离基线）。 */
  getFullText(): string {
    const parts = this.segments.map((s) => s.text);
    if (this.currentModelText) {
      const strippedCurrent = this.stripCutBase(this.currentModelText);
      if (strippedCurrent) {
        parts.push(strippedCurrent);
      }
    }
    return parts.join(SEGMENT_SEPARATOR);
  }

  /**
   * 高版本append:false终帧文本：排除早前model过程段，只保留最后一轮模型文本
   * 与injected工具段。legacy继续使用getFullText()的跨轮叠加语义，避免把高版本
   * “最终答案”合同误套到低版本append:true增量展示链路。
   */
  private getFinalText(): string {
    const parts: string[] = [];
    let lastLatchedModelIndex = -1;
    if (!this.currentModelText) {
      for (let i = 0; i < this.segments.length; i++) {
        if (this.segments[i].kind === "model") lastLatchedModelIndex = i;
      }
    }
    for (let i = 0; i < this.segments.length; i++) {
      const segment = this.segments[i];
      if (segment.kind === "injected" || i === lastLatchedModelIndex) {
        parts.push(segment.text);
      }
    }
    if (this.currentModelText) {
      const strippedCurrent = this.stripCutBase(this.currentModelText);
      if (strippedCurrent) parts.push(strippedCurrent);
    }
    return parts.join(SEGMENT_SEPARATOR);
  }

  /** 是否有任何已装配内容（已锁存段或当前模型文本非空）。 */
  hasContent(): boolean {
    return this.segments.length > 0 || this.currentModelText.length > 0;
  }

  /**
   * 分段边界切分（工具调用边界、streamingTextId 轮换时调用）：
   * 已装配内容（含当前模型文本）全部移出全文本 —— 之后的
   * getFullText()/finalize() 只返回边界之后新段的文本，新 streamingTextId
   * 的文本帧不再叠加携带旧 id 段的内容。
   * withBaseline=true（正文段中途切换：正文→思考切换）时把切分前全文本
   * 锁存为基线前缀：SDK 快照在同一模型调用内跨切换续流仍含切换前文本，
   * 后续读出（getFullText/锁存段入库）剥离该前缀，只保留增量。
   * withBaseline=false（工具边界）：新模型调用的快照不含旧段文本，无需
   * 基线（直接清空，前缀剥离随之失效）。
   * canonical 权威文本只在 turn 末尾 deliver(kind=final) 时捕获（晚于任何
   * 切分），不在此处清除。无内容时为 no-op。
   */
  cutSegment(withBaseline = false): void {
    if (withBaseline) {
      // 基线 = 旧基线 + 增量段（增量段已剥离旧基线），等价于切分前未剥离
      // 全文本；叠加锁存保证多次中途切换后基线仍是快照的完整前缀。
      this.cutBaseText = this.cutBaseText + this.getFullText();
    } else {
      this.cutBaseText = "";
    }
    this.segments = [];
    this.currentModelText = "";
  }

  /** 新 turn 清空（dispatcher 创建时调用；终帧发出后也应复位）。 */
  reset(): void {
    this.segments = [];
    this.currentModelText = "";
    this.canonicalFinalText = "";
    this.cutBaseText = "";
  }
}
