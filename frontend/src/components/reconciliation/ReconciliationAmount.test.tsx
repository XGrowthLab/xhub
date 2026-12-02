import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { I18nProvider } from "@/i18n";
import ReconciliationAmount from "./ReconciliationAmount";
beforeEach(() => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});

/** 缺配对按方向翻译，空金额仍未知，真实零和范围外优先；覆盖双语边界，不产生请求，结束清理DOM。 */
it.each(["zh-CN", "en"] as const)("labels unmatched bills without replacing known zeros in %s", (locale) => {
  render(
    <I18nProvider initialLocale={locale}>
      <ReconciliationAmount missingReason="unmatchedXhubBill" />
      <ReconciliationAmount value="" missingReason="unmatchedSupplierBill" />
      <ReconciliationAmount missingReason="notComparable" difference />
      <ReconciliationAmount value="" />
      <ReconciliationAmount value="0" missingReason="unmatchedXhubBill" />
      <ReconciliationAmount excluded missingReason="notComparable" />
    </I18nProvider>,
  );
  const en = locale === "en";
  expect(screen.getByText(en ? "No matching XHub bill" : "未匹配 XHub 账单")).toBeVisible();
  expect(screen.getByText(en ? "No matching supplier bill" : "未匹配上游账单")).toBeVisible();
  expect(screen.getByText(en ? "Cannot compare" : "无法比较")).toBeVisible();
  expect(screen.getByText(en ? "Unknown" : "未知")).toBeVisible();
  expect(screen.getByText("0.000000")).toBeVisible();
  expect(screen.getByLabelText(en ? "Excluded from this comparison" : "未参与本期核对")).toHaveTextContent("—");
});
afterEach(cleanup);

/** 验证中英文金额展示区分非零尾差、未知和排除；原金额仅作悬浮证据，结束清理DOM，无外部请求。 */
it.each(["zh-CN", "en"] as const)("distinguishes tiny, missing and excluded amounts in %s", (locale) => {
  render(
    <I18nProvider initialLocale={locale}>
      <ReconciliationAmount value="-0.00000000002" difference />
      <ReconciliationAmount value="0.132946023219999999974" digits={4} />
      <ReconciliationAmount />
      <ReconciliationAmount excluded />
      <ReconciliationAmount value="0.00000000001" difference withinPrecision />
    </I18nProvider>,
  );
  expect(screen.getByText(locale === "en" ? "Below 0.000001" : "不足 0.000001")).toHaveAttribute(
    "title",
    expect.stringContaining("-0.00000000002"),
  );
  expect(screen.getByText("≈ 0.1329")).toBeVisible();
  expect(screen.getByText(locale === "en" ? "Unknown" : "未知")).toBeVisible();
  expect(screen.getByLabelText(locale === "en" ? "Excluded from this comparison" : "未参与本期核对")).toHaveTextContent(
    "—",
  );
  expect(screen.getByLabelText(locale === "en" ? "Within precision" : "精度内一致")).toHaveTextContent("—");
  expect(screen.getByLabelText(locale === "en" ? "Within precision" : "精度内一致")).toHaveAttribute(
    "title",
    expect.stringContaining("0.00000000001"),
  );
});
