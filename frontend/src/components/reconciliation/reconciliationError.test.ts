import { expect, it } from "vitest";
import { ApiError } from "@/lib/http/client";
import { translate } from "@/i18n/translate";
import { reconciliationError } from "./reconciliationError";

/** 验证采集不完整的接口码安全映射，以及币种/分页提示中英双语齐全；内存测试不访问上游。 */
it("localizes incomplete pages and unsupported currencies without exposing upstream errors", () => {
  const key = reconciliationError(
    new ApiError("private upstream body", 502, { error: { type: "reconciliation_collection_incomplete" } }),
  );
  expect(key).toBe("reconciliation_collection_incomplete");
  expect(translate("en", `reconciliation.errors.${key}`)).toContain("no batch was published");
  expect(translate("zh-CN", `reconciliation.errors.${key}`)).toContain("未发布对账批次");
  expect(translate("en", "reconciliation.reasons.unsupported_currency")).toContain("excluded from USD");
  expect(translate("zh-CN", "reconciliation.reasons.unsupported_currency")).toContain("原金额已保留");
  expect(translate("en", "reconciliation.reasons.import_event_deduplication")).toContain(
    "only one original billing event",
  );
  expect(translate("zh-CN", "reconciliation.reasons.import_event_deduplication")).toContain("只有一个原始计费事件");
  expect(reconciliationError(new ApiError("private upstream body", 502, { error: { type: "secret-error" } }))).toBe(
    "failed",
  );
  const future = reconciliationError(new ApiError("private diagnostic", 400, { error: { code: "reconciliation_period_not_started" } }));
  expect(translate("en", `reconciliation.errors.${future}`)).toContain("has not started");
  expect(translate("zh-CN", `reconciliation.errors.${future}`)).toContain("尚未开始");
});
