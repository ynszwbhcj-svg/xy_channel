// work-activity-reporter 技能 → taskType 映射测试。
// VITEST 环境下 readReportEnvConfig 恒返回 null（真实网络禁发），
// reportWorkActivity 在 env 校验处即返回，因此这里只验证
// reportSkillInvocation 的映射命中/不命中行为（经 logger.log 留痕观测）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "../src/utils/logger.js";
import { reportSkillInvocation } from "../src/utils/work-activity-reporter.js";

describe("work-activity-reporter skill mapping", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  function matchedTaskType(): string | null {
    for (const call of logSpy.mock.calls) {
      const msg = String(call[0] ?? "");
      const m = msg.match(/\[WORK-REPORT\] skill matched: \S+ → (\w+)/);
      if (m) return m[1];
    }
    return null;
  }

  it("minimax-music-gen 命中 work_generate_music", () => {
    reportSkillInvocation("minimax-music-gen", { sessionId: "s1", taskId: "t1" });
    expect(matchedTaskType()).toBe("work_generate_music");
  });

  it("技能名大小写不敏感：Minimax-Music-Gen 同样命中", () => {
    reportSkillInvocation("Minimax-Music-Gen", { sessionId: "s1", taskId: "t1" });
    expect(matchedTaskType()).toBe("work_generate_music");
  });

  it("未观注的技能不上报（无 skill matched 留痕）", () => {
    reportSkillInvocation("some-unknown-skill", { sessionId: "s1", taskId: "t1" });
    expect(matchedTaskType()).toBeNull();
  });

  it("既有映射回归：xiaoyi-ppt 仍命中 work_generate_ppt", () => {
    reportSkillInvocation("xiaoyi-ppt", { sessionId: "s1", taskId: "t1" });
    expect(matchedTaskType()).toBe("work_generate_ppt");
  });
});
