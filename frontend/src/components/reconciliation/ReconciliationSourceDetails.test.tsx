import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { translate } from "@/i18n/translate";
import ReconciliationSourceDetails from "./ReconciliationSourceDetails";
import type { Capability, Source } from "./types";

const source: Source = {
  id: "source",
  name: "Customer original name",
  platform: "newapi",
  base_url: "https://billing.example",
  account_id: "7",
  upstream_key_ids: [],
  supplier_ids: ["a"],
  supplier_names: ["Customer provider"],
  timezone: "UTC",
  has_credential: true,
};
const capability: Capability = {
  platform: "newapi",
  level: "logs",
  can_sync: true,
  can_import: true,
  verified_at: "2026-12-03",
  sample_count: 2,
  limitations: ["attempt_history_incomplete", "pricing_rule_not_verified"],
  upstream_version: "v1.0.0-rc.52",
  upstream_version_source: "/api/status",
};
const actions = { onEdit: vi.fn(), onVerify: vi.fn(), onDelete: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});
afterEach(cleanup);

/** 两种语言均展示样本、自报版本和明确Key范围；通用核验边界不冒充故障，按需说明不宣称完整计费认证。 */
it.each(["zh-CN", "en"] as const)(
  "shows read capability and reported version without generic failure messages in %s",
  async (locale) => {
    const user = userEvent.setup();
    const t = (key: string) => translate(locale, key);
    render(
      <I18nProvider initialLocale={locale}>
        <ReconciliationSourceDetails source={source} capability={capability} busy={false} {...actions} />
      </I18nProvider>,
    );
    expect(screen.getByText(t("reconciliation.onboarding.allKeys"))).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(translate(locale, "reconciliation.verified", { count: 2 }));
    expect(screen.getByText("v1.0.0-rc.52")).toBeVisible();
    expect(screen.getByText("/api/status")).not.toBeVisible();
    expect(screen.queryByText(t("reconciliation.reasons.attempt_history_incomplete"))).not.toBeInTheDocument();
    expect(screen.queryByText(t("reconciliation.reasons.pricing_rule_not_verified"))).not.toBeInTheDocument();
    await user.click(screen.getByText(t("reconciliation.workspace.connectionLimits"), { selector: "summary" }));
    expect(screen.getByText(t("reconciliation.onboarding.checkScope"))).toBeVisible();
    expect(screen.getByText("/api/status")).toBeVisible();
    await user.click(screen.getByRole("button", { name: t("reconciliation.verify") }));
    expect(actions.onVerify).toHaveBeenCalledOnce();
  },
);

/** 能力为false时即使意外附带样本也不得显示成功；缺凭据及未公开版本保持可见，不伪造认证结果。 */
it.each(["zh-CN", "en"] as const)("does not show success when synchronization is unavailable in %s", (locale) => {
  const t = (key: string) => translate(locale, key);
  const unavailable = {
    ...capability,
    can_sync: false,
    limitations: ["credential_required"],
    upstream_version: undefined,
    upstream_version_source: undefined,
  };
  render(
    <I18nProvider initialLocale={locale}>
      <ReconciliationSourceDetails
        source={{ ...source, has_credential: false }}
        capability={unavailable}
        busy={false}
        {...actions}
      />
    </I18nProvider>,
  );
  expect(screen.getByRole("status")).toHaveTextContent(t("reconciliation.onboarding.notReady"));
  expect(screen.getByText(t("reconciliation.reasons.credential_required"))).toBeVisible();
  expect(screen.getByText(t("reconciliation.onboarding.versionUnavailable"))).toBeVisible();
  expect(screen.queryByText(translate(locale, "reconciliation.verified", { count: 2 }))).not.toBeInTheDocument();
});

/** 无样本仅表明接口可读，未知版本不影响该结果；显式Key编号保留，忙碌时操作禁用。 */
it("keeps empty sample and unknown version boundaries visible", () => {
  const empty = {
    ...capability,
    sample_count: 0,
    limitations: ["no_sample_records"],
    upstream_version: "",
    upstream_version_source: "",
  };
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationSourceDetails
        source={{ ...source, upstream_key_ids: ["3", "5"] }}
        capability={empty}
        busy
        {...actions}
      />
    </I18nProvider>,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Billing endpoint readable; no samples yet");
  expect(screen.queryByText("No historical sample records")).not.toBeInTheDocument();
  expect(screen.getByText("3, 5")).toBeVisible();
  expect(screen.getByText("Upstream version unavailable")).toBeVisible();
  for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
});

/** 尚未验证时只展示已配置状态，不显示成功或推测版本；编辑、删除回调保持可用，无网络副作用。 */
it("shows configured authorization without claiming a verified connection", async () => {
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationSourceDetails source={source} capability={null} busy={false} {...actions} />
    </I18nProvider>,
  );
  expect(screen.getByText("Billing credential configured")).toBeVisible();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Edit", exact: true }));
  await user.click(screen.getByRole("button", { name: "Delete source" }));
  expect(actions.onEdit).toHaveBeenCalledOnce();
  expect(actions.onDelete).toHaveBeenCalledOnce();
});
