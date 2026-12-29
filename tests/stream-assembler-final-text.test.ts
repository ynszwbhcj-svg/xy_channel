import { describe, expect, it } from "vitest";

import { StreamAssembler } from "../src/conversation/stream-assembler.js";

describe("StreamAssembler high-version final text", () => {
  it("keeps earlier model progress in fullText but excludes it from finalText", () => {
    const assembler = new StreamAssembler();
    assembler.onStreamText("过程段A");
    assembler.onStreamText("过程段B");
    assembler.onFinalText("最终答案");

    const result = assembler.finalize();

    // 流式与legacy继续使用原有fullText聚合语义。
    expect(result.fullText).toBe("过程段A\n最终答案");
    // 高版本append:false终帧只携带最后一轮canonical，不带早前过程段。
    expect(result.finalText).toBe("最终答案");
    expect(result.resolvedLastText).toBe("最终答案");
  });

  it("preserves injected artifacts in their original order around the canonical answer", () => {
    const assembler = new StreamAssembler();
    assembler.onStreamText("过程段A");
    assembler.injectArtifact("<card>A</card>");
    assembler.onStreamText("过程段B");
    assembler.injectArtifact("<card>B</card>");
    assembler.onFinalText("最终答案");

    const result = assembler.finalize();

    expect(result.fullText).toBe("过程段A\n<card>A</card>\n最终答案\n<card>B</card>");
    expect(result.finalText).toBe("<card>A</card>\n最终答案\n<card>B</card>");
    expect(result.finalText).not.toContain("过程段");
  });

  it("uses the last model text when no canonical final is available", () => {
    const assembler = new StreamAssembler();
    assembler.onStreamText("过程段A");
    assembler.onStreamText("过程段B");

    const result = assembler.finalize();

    expect(result.fullText).toBe("过程段A\n过程段B");
    expect(result.finalText).toBe("过程段B");
    expect(result.diagnostic).toBe("no-canonical");
  });

  it("does not change normal single-model or ACP pure-deliver results", () => {
    const single = new StreamAssembler();
    single.onStreamText("正常回复");
    single.onFinalText("正常回复");
    expect(single.finalize()).toMatchObject({
      fullText: "正常回复",
      finalText: "正常回复",
      diagnostic: "match",
    });

    const acp = new StreamAssembler();
    acp.onFinalText("ACP最终回复");
    expect(acp.finalize()).toMatchObject({
      fullText: "ACP最终回复",
      finalText: "ACP最终回复",
    });
  });

  it("keeps legacy non-accumulating fullText semantics unchanged", () => {
    const assembler = new StreamAssembler({ accumulateModelSegments: false });
    assembler.onStreamText("模型轮A");
    assembler.onStreamText("模型轮B");
    assembler.injectArtifact("<card/>");
    assembler.onFinalText("最终答案");

    const result = assembler.finalize();

    expect(result.fullText).toBe("<card/>\n最终答案");
    expect(result.finalText).toBe(result.fullText);
  });

  it("retains an empty-terminal fallback when there is no content", () => {
    const assembler = new StreamAssembler();
    const result = assembler.finalize();

    expect(result.fullText).toBe("");
    expect(result.finalText).toBe("");
  });
});
