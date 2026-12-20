import { expect, it } from "vitest";
import { displayChoices } from "./PlanPresentation";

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
