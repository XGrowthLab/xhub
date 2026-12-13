import { describe, expect, it } from "vitest";
import { en } from "./messages/en";
import { zhCN } from "./messages/zh-CN";
import { collectKeys, translate } from "./translate";

describe("version update messages", () => {
  /** 读取发布页面实际加载的双语字典，核对键及动态参数，防止缺词被语言回退掩盖。只读，无测试数据。 */
  it("keeps the same update keys and placeholders in both languages", () => {
    const paths = collectKeys(en.versionUpdates, "versionUpdates");
    expect(collectKeys(zhCN.versionUpdates, "versionUpdates").sort()).toEqual(paths.sort());
    for (const name of paths) {
      const localized = translate("zh-CN", name);
      const text = translate("en", name);
      // 分支名是构建标识，两个语言都必须保留原始的 main。
      if (name === "versionUpdates.mainBuild") {
        expect(localized).toBe("main · {revision}");
      } else {
        expect(localized, name).toMatch(/\p{Script=Han}/u);
      }
      expect(localized.match(/\{\w+\}/g)?.sort(), name).toEqual(text.match(/\{\w+\}/g)?.sort());
    }
  });

  /** 无需后台，使用带原始输入和占位符的版本名称，验证切换语言不改动插入值，缺参和未知键可识别。 */
  it("preserves the supplied version and makes missing information visible", () => {
    const version = "v1.2.3-beta.1+自建.{name}";
    expect(translate("zh-CN", "versionUpdates.confirmApply", { version })).toBe(`更新到 ${version}`);
    expect(translate("en", "versionUpdates.confirmApply", { version })).toBe(`Update to ${version}`);
    expect(translate("zh-CN", "versionUpdates.confirmApply")).toContain("{version}");
    expect(translate("en", "versionUpdates.unknownMessage")).toBe("versionUpdates.unknownMessage");
  });
});
