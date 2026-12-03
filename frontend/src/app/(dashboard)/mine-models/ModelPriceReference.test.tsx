import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import { I18nProvider, LOCALE_COOKIE, translate } from "@/i18n";
import { setActiveLocale } from "@/i18n/runtime";
import { grantedModelCards, type MyModelCard } from "./grantedModelCards";
import { MyModels } from "./MyModels";
import { ModelPriceDetails } from "./ModelPriceDetails";

/** 构造含不同输入/输出倍率与原币的卡片；仅用于组件，不调用真实价格来源或修改用户模型。 */
function modelFixture(): MyModelCard {
  const rates = [
    { measure: "token", side: "input", variant: "uncached", window: "all", usd: 0.00000144928 },
    { measure: "token", side: "output", window: "all", usd: 0.00000434783 },
  ];
  return {
    ...grantedModelCards(["reference-readable"], [])[0],
    rates,
    price_reference: {
      status: "available",
      source: "https://api.modelink.ai/v1/market/models",
      model_id: "qwen/qwen4-max",
      generated_at: "2026-12-03T00:00:00Z",
      rates: rates.map((rate, index) => ({
        ...rate,
        current_usd: rate.usd,
        reference_usd: rate.usd / (index + 1),
        relative_multiplier: index + 1,
        original_quote: { currency: "CNY", amount: 0.01, unit_size: 1000, unit_name: "token" },
      })),
    },
  };
}

/** 每例清除测试语言偏好；只操作 jsdom，测试框架自动卸载组件，无用户数据。 */
beforeEach(() => {
  localStorage.removeItem(LOCALE_COOKIE);
  document.cookie = `${LOCALE_COOKIE}=;path=/;max-age=0`;
});

// 两种语言分别验证短价、卡片倍率、详情来源和可展开精确值；当前收费语义与来源币种说明完整切换。
it.each(["en", "zh-CN"] as const)(
  "shows readable current price and separate reference multipliers in %s",
  async (locale) => {
    setActiveLocale(locale);
    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale={locale}>
        <MyModels models={[modelFixture()]} />
      </I18nProvider>,
    );
    const card = screen.getByRole("article");
    expect(within(card).getByText("$1.44928")).toBeInTheDocument();
    expect(
      within(card).getByText(translate(locale, "myModels.relativeMultiplierSummary", { multiplier: "1" })),
    ).toBeInTheDocument();
    expect(
      within(card).getByText(translate(locale, "myModels.relativeMultiplierSummary", { multiplier: "2" })),
    ).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: translate(locale, "consoleUi.modelDetails") }));
    const detail = screen.getByRole("dialog");
    expect(within(detail).getByText(translate(locale, "myModels.referenceHelp"))).toBeInTheDocument();
    expect(within(detail).getByRole("link", { name: translate(locale, "myModels.referenceSource") })).toHaveAttribute(
      "href",
      "https://api.modelink.ai/v1/market/models",
    );
    const table = within(detail).getByRole("table", { name: translate(locale, "myModels.pricing") });
    expect(
      within(table).getByRole("columnheader", { name: translate(locale, "myModels.relativeMultiplier") }),
    ).toBeInTheDocument();
    expect(within(table).getByText("1×")).toBeInTheDocument();
    expect(within(table).getByText("2×")).toBeInTheDocument();
    await user.click(within(detail).getByText(translate(locale, "myModels.exactPrices")));
    expect(
      within(detail).getByText(translate(locale, "myModels.exactCurrent", { price: "$1.44928" }), { exact: false }),
    ).toBeVisible();
    const originalValues = { amount: "0.01", currency: "CNY", size: "1,000", unit: "token" };
    expect(within(detail).getAllByText(translate(locale, "myModels.originalQuote", originalValues))).toHaveLength(2);
  },
);

// 参考读取失败或零基价仍保留现价，展示未知及具体原因；双语文案不泄漏后台原文，不猜一倍。
it.each(["en", "zh-CN"] as const)("explains unknown references and zero bases in %s", async (locale) => {
  setActiveLocale(locale);
  const model = modelFixture();
  model.price_reference!.status = "partial";
  model.price_reference!.reason = "incomplete_comparison";
  const row = model.price_reference!.rates![0];
  row.reference_usd = 0;
  row.relative_multiplier = undefined;
  row.reason = "zero_reference_price";
  render(
    <I18nProvider initialLocale={locale}>
      <ModelPriceDetails model={model} />
    </I18nProvider>,
  );
  const table = screen.getByRole("table");
  expect(within(table).getByText("$1.44928")).toBeInTheDocument();
  expect(within(table).getByText(translate(locale, "myModels.referenceUnknown"))).toBeInTheDocument();
  expect(within(table).queryByText("1×")).not.toBeInTheDocument();
  await userEvent.setup().click(screen.getByText(translate(locale, "myModels.exactPrices")));
  expect(screen.getByText(translate(locale, "myModels.referenceReasons.zero_reference_price"))).toBeVisible();
});
