import { expect, it } from "vitest";
import { displayChoices, planTitleText } from "./PlanPresentation";

/** 选项字母仅用于展示，保留英文开头和原有编号。测试空数组、混排、超过 Z 以及不可解析的标题，不写任何业务数据。 */
it("adds stable presentation letters without rewriting saved titles", () => {
  const choices = [{ label: "AI 工具" }, { label: "B · 发票" }, { label: "整理文档" }, { label: "A" }, { label: "F." }];
  expect(displayChoices(choices)).toEqual([
    { code: "C", text: "AI 工具" },
    { code: "B", text: "发票" },
    { code: "D", text: "整理文档" },
    { code: "A", text: "" },
    { code: "E", text: "F." },
  ]);
  expect(choices[1].label).toBe("B · 发票");
  expect(displayChoices([])).toEqual([]);
  expect(displayChoices(Array(27).fill({ label: "Demo" }))[26].code).toBe("AA");
});

/** 纯函数检查任务与标题采用一致的用途拆分；仅移除完整末尾用途，保留空标题、异语标题和句中用途，无持久化数据。 */
it("separates only an exact trailing plan purpose when the title still has text", () => {
  expect(planTitleText("产品问卷 · 仅收集", "仅收集")).toBe("产品问卷");
  expect(planTitleText("产品问卷 · 仅收集", "Survey only")).toBe("产品问卷 · 仅收集");
  expect(planTitleText(" · 仅收集", "仅收集")).toBe(" · 仅收集");
  expect(planTitleText("研发 · 仅收集意见", "仅收集")).toBe("研发 · 仅收集意见");
  expect(planTitleText("Task · ", "")).toBe("Task · ");
  expect(planTitleText("", "Survey")).toBe("");
});
