import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import PricingAnalysis, { PricingReferenceEvidence } from "./PricingAnalysis";
import { PricingReasons } from "./PricingReasons";
import type { PricingAnalysisData } from "./pricingTypes";
afterEach(cleanup);
/** 每例清理语言偏好，避免双语场景串扰；仅清理测试浏览器存储。 */
beforeEach(() => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});
const analysis: PricingAnalysisData = {
  version: "rule-v2",
  normalization: {
    status: "normalized",
    contract: "newapi_04dfcbb7",
    evidence_hash: "evidence",
    reasons: [],
    usage: { ordinary_input: 100, cache_write_5m: 30, cache_write_1h: 40, output_total: 10, reasoning_tokens: null },
  },
  estimate: {
    status: "reference_only",
    reference_usd: "0.0002695",
    components: [{ dimension: "cache_write_1h", quantity: 40, usd_per_million: "2", amount_usd: "0.00008" }],
    reasons: ["execution_context_unverified"],
  },
  differences: [],
  xhub_snapshot: {
    status: "billed_reference_only",
    reasons: ["billed_quantities_not_independent_usage"],
    estimate: { status: "reference_only", components: [], reasons: [] },
    recomputed_usd: "0.000539",
    xhub_amount_usd: "0.000539",
    arithmetic_difference_usd: "0",
    rate_differences: [{ dimension: "cache_write_1h", billed_rate: "4", reference_rate: "2", difference: "2" }],
    usage_differences: [{ dimension: "cache_write_1h", supplier: 40, xhub_billed: 40, difference: 0 }],
    difference_components: [
      { kind: "supplier_usage_minus_xhub_billed_reference", amount_usd: "0" },
      { kind: "supplier_observed_minus_reference", amount_usd: "0.0001305" },
      { kind: "xhub_reference_minus_observed", amount_usd: "-0.0002695" },
    ],
  },
};
/** 测试用语言切换按钮，只切换i18n上下文，不改服务器数据或金额。 */
function SwitchLanguage() {
  const { setLocale } = useI18n();
  return <button onClick={() => setLocale("en")}>EN</button>;
}

/** 缺少other的提示必须指导补全日志，与契约选择未知区分；验证双语切换，测试后清理DOM。 */
it("explains missing NewAPI log evidence separately from a contract problem", async () => {
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="zh-CN">
      <SwitchLanguage />
      <PricingReasons reasons={["usage_other_evidence_missing", "price_snapshot_unpriced"]} />
    </I18nProvider>,
  );
  expect(screen.getByText("NewAPI 缓存证据（other）缺失或损坏，请获取完整日志")).toBeVisible();
  expect(screen.getByText("XHub 未完成此请求计价；入账金额为零不代表免费使用")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "EN" }));
  expect(
    screen.getByText("NewAPI cache evidence (other) is missing or invalid; obtain the complete log"),
  ).toBeVisible();
  expect(screen.queryByText("用量语义或版本契约未知")).not.toBeInTheDocument();
  expect(
    screen.getByText("XHub did not price this request; a zero recorded amount does not mean free usage"),
  ).toBeVisible();
});

/** 验证分项、互斥桶、未知推理及三项守恒证据在中英文可见；不重算金额，结束清理DOM。 */
it("shows exact components, unknown reasoning and conserving differences in both languages", async () => {
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="zh-CN">
      <SwitchLanguage />
      <PricingAnalysis analysis={analysis} />
    </I18nProvider>,
  );
  await user.click(screen.getByText("价格与用量分析"));
  expect(screen.getByText("0.0002695 USD")).toBeVisible();
  expect(screen.getByText("三项守恒差额")).toBeVisible();
  expect(within(screen.getByRole("table", { name: "互斥用量分桶" })).getByText("未知")).toBeVisible();
  expect(screen.getByText("-0.0002695 USD")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "EN" }));
  expect(screen.getByText("Three-part conserving difference")).toBeVisible();
  expect(
    screen.getByText("Snapshot quantities are billed quantities, not independent usage measurements"),
  ).toBeVisible();
  expect(screen.getByText("0.0001305 USD")).toBeVisible();
  expect(screen.queryByText("三项守恒差额")).not.toBeInTheDocument();
});

/** 旧批次缺分析和未知原因不能显示为0；维度原因本地化，未来代码保留可定位编号。 */
it("explains missing analyses and unknown reason codes without inventing prices", async () => {
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="en">
      <PricingAnalysis />
      <PricingReasons
        reasons={[
          "unsupported_price_dimension:cache_write_12h",
          "usage_semantics_unknown",
          "usage_semantics_unknown",
          "future_rule",
        ]}
      />
    </I18nProvider>,
  );
  await user.click(screen.getByText("Pricing and usage analysis"));
  expect(screen.getByText(/This run has no pricing analysis/)).toBeVisible();
  expect(screen.getByText("Unsupported nonzero billing dimension: Cache write (12 hours)")).toBeVisible();
  expect(screen.getAllByText("Usage semantics or version contract is unknown")).toHaveLength(1);
  expect(screen.getByText("Unrecognized evidence code: future_rule")).toBeVisible();
  expect(screen.queryByText("0 USD")).not.toBeInTheDocument();
});

/** 官方依据链接只允许HTTPS，缺有效期保持未知；历史标志和摘要均可读，无网络副作用。 */
it("shows reference intervals and rejects unsafe source links", () => {
  render(
    <I18nProvider initialLocale="en">
      <PricingReferenceEvidence
        reference={{
          status: "snapshot_verified",
          source_urls: ["https://platform.claude.com/docs/en/about-claude/pricing", "javascript:alert(1)"],
          checked_at: "2026-12-01",
          hash: "hash-v2",
          historical: true,
        }}
      />
    </I18nProvider>,
  );
  expect(screen.getAllByRole("link")).toHaveLength(1);
  expect(screen.getByText("Known effective interval: Unknown to Unknown")).toBeVisible();
  expect(screen.getByText(/This is a historical model reference/)).toBeVisible();
});
