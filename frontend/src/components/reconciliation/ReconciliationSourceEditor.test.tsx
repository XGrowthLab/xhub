import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import ReconciliationSourceEditor, { type SourceDraft } from "./ReconciliationSourceEditor";
import type { Source } from "./types";

const source: Source = {
  id: "source",
  name: "用户原文",
  platform: "newapi",
  base_url: "https://billing.example",
  account_id: "7",
  upstream_key_ids: ["3"],
  supplier_ids: ["a"],
  timezone: "UTC",
  has_credential: true,
};
const initial: SourceDraft = {
  name: "用户原文",
  platform: "newapi",
  base_url: source.base_url,
  account_id: "7",
  keys: "",
  supplier_ids: [],
  timezone: "Asia/Shanghai",
  credential: "",
  refresh_token: "",
  usage_contract: "unknown",
};
const suppliers = [
  { id: "a", credential_name: "Connection A" },
  { id: "b", credential_name: "Connection B" },
];

/** 使用真实状态与国际化驱动草稿；参数控制初值、编辑来源、忙碌/失败和保存回调，测试结束清理 DOM。
 * 语言按钮仅用于组件测试，不发送网络请求；保存回调记录用户实际值而不翻译用户内容。 */
function EditorHarness({
  draft = initial,
  existing,
  busy = false,
  error = "",
  choices = suppliers,
  save = vi.fn(),
  close = vi.fn(),
}: {
  draft?: SourceDraft;
  existing?: Source;
  busy?: boolean;
  error?: string;
  choices?: typeof suppliers;
  save?: (draft: SourceDraft) => void;
  close?: () => void;
}) {
  const [form, setForm] = useState(draft);
  const { setLocale } = useI18n();
  return (
    <>
      <button onClick={() => setLocale("en")}>Switch test language</button>
      <ReconciliationSourceEditor
        open
        editing={existing?.id || ""}
        source={existing}
        busy={busy}
        error={error}
        form={form}
        setForm={setForm}
        suppliers={choices}
        onSave={() => save(form)}
        onClose={close}
      />
    </>
  );
}
beforeEach(() => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});
afterEach(cleanup);

/** 验证短标签、平台用户/Key说明、留空范围和不预选供应商；切换语言及折叠不改用户原文或高级值。 */
it("groups connection and scope, preserves advanced values, and switches language", async () => {
  const user = userEvent.setup();
  const save = vi.fn();
  render(
    <I18nProvider initialLocale="zh-CN">
      <EditorHarness save={save} />
    </I18nProvider>,
  );
  expect(screen.getByRole("group", { name: "账单连接", exact: true })).toBeVisible();
  expect(screen.getByRole("group", { name: "对账范围", exact: true })).toBeVisible();
  expect(screen.getByLabelText("平台用户 ID")).toHaveAccessibleDescription(/不是用户名或邮箱/);
  expect(screen.getByLabelText("账单 Key 编号（可选）")).toHaveAccessibleDescription(
    /token_id.*留空：核对该账号的全部 Key/,
  );
  for (const checkbox of screen.getAllByRole("checkbox")) expect(checkbox).not.toBeChecked();
  expect(screen.getByLabelText("账期时区")).not.toBeVisible();
  await user.click(screen.getByText("高级设置", { selector: "summary" }));
  await user.selectOptions(screen.getByLabelText("用量解析规则"), "newapi_04dfcbb7");
  await user.click(screen.getByLabelText("Connection A"));
  await user.click(screen.getByText("高级设置", { selector: "summary" }));
  await user.click(screen.getByRole("button", { name: "Switch test language", hidden: true }));
  expect(screen.getByLabelText("Name")).toHaveValue("用户原文");
  expect(screen.getByRole("group", { name: "Billing connection", exact: true })).toBeVisible();
  expect(screen.getByLabelText("Platform user ID")).toHaveAccessibleDescription(/not a username or email/);
  expect(screen.getByLabelText("Billing key IDs (optional)")).toHaveAccessibleDescription(/all keys for this account/);
  await user.click(screen.getByRole("button", { name: "Save source" }));
  const expectedScope = {
    name: "用户原文",
    supplier_ids: ["a"],
    keys: "",
    timezone: "Asia/Shanghai",
    usage_contract: "newapi_04dfcbb7",
  };
  expect(save).toHaveBeenCalledWith(expect.objectContaining(expectedScope));
});

/** 验证已配置秘密不回填，只有原身份一致才提示保留；身份改变不擅自保存，取消只调用关闭回调。 */
it("explains blank credential preservation only for an unchanged identity", async () => {
  const user = userEvent.setup();
  const close = vi.fn(),
    save = vi.fn();
  render(
    <I18nProvider initialLocale="en">
      <EditorHarness existing={source} close={close} save={save} />
    </I18nProvider>,
  );
  expect(screen.getByLabelText("Billing credential")).toHaveValue("");
  expect(screen.getByLabelText("Billing credential")).toHaveAccessibleDescription(
    /Leave blank to retain authorization/,
  );
  await user.clear(screen.getByLabelText("Platform user ID"));
  await user.type(screen.getByLabelText("Platform user ID"), "8");
  expect(screen.getByLabelText("Billing credential")).toHaveAccessibleDescription(
    /changed. Enter a new billing credential/,
  );
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(close).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
});

/** 切换平台必须清空不兼容秘密和解析规则，但保留用户填写的账号、Key和供应商；Sub2说明与可选刷新字段可见。 */
it("clears incompatible authorization drafts on platform change without choosing scope", async () => {
  const user = userEvent.setup();
  const save = vi.fn();
  const draft = {
    ...initial,
    credential: "old-pat",
    refresh_token: "old-refresh",
    usage_contract: "newapi_04dfcbb7",
    keys: "3, 5",
    supplier_ids: ["a"],
  };
  render(
    <I18nProvider initialLocale="en">
      <EditorHarness draft={draft} save={save} />
    </I18nProvider>,
  );
  await user.selectOptions(screen.getByLabelText("Billing platform"), "sub2api");
  expect(screen.getByLabelText("Billing credential")).toHaveValue("");
  expect(screen.getByLabelText("Billing credential")).toHaveAccessibleDescription(/access_token \(JWT\)/);
  expect(screen.getByLabelText("Billing key IDs (optional)")).toHaveAccessibleDescription(/api_key_id/);
  await user.click(screen.getByText("Advanced settings", { selector: "summary" }));
  expect(screen.getByLabelText("Usage parsing rules")).toHaveValue("unknown");
  expect(screen.getByLabelText("Refresh token (optional)")).toHaveValue("");
  await user.click(screen.getByRole("button", { name: "Save source" }));
  const expectedScope = {
    platform: "sub2api",
    account_id: "7",
    keys: "3, 5",
    supplier_ids: ["a"],
    credential: "",
    refresh_token: "",
    usage_contract: "unknown",
  };
  expect(save).toHaveBeenCalledWith(expect.objectContaining(expectedScope));
});

/** 验证无供应商、服务失败和忙碌时均有明确状态；保存/取消不会重复触发，原草稿保留。 */
it("shows empty scope and translated failure while disabling writes during save", async () => {
  const user = userEvent.setup();
  const save = vi.fn(),
    close = vi.fn();
  render(
    <I18nProvider initialLocale="zh-CN">
      <EditorHarness busy error="reconciliation_upstream" choices={[]} save={save} close={close} />
    </I18nProvider>,
  );
  expect(screen.getByText(/暂无模型提供商连接/)).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("无法完整读取上游账单");
  expect(screen.getByLabelText("名称")).toHaveValue("用户原文");
  expect(screen.getByRole("button", { name: "保存数据源" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "取消", exact: true })).toBeDisabled();
  await user.keyboard("{Escape}");
  expect(close).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

/** 清空必填时区后即使收起高级选项，提交校验也应重新展开字段且保留原输入，不静默改成UTC。 */
it("opens advanced options when a hidden required timezone is invalid", async () => {
  const user = userEvent.setup();
  const save = vi.fn();
  render(
    <I18nProvider initialLocale="en">
      <EditorHarness save={save} />
    </I18nProvider>,
  );
  await user.click(screen.getByText("Advanced settings", { selector: "summary" }));
  await user.clear(screen.getByLabelText("Billing timezone"));
  await user.click(screen.getByText("Advanced settings", { selector: "summary" }));
  expect(screen.getByLabelText("Billing timezone")).not.toBeVisible();
  await user.click(screen.getByRole("button", { name: "Save source" }));
  expect(screen.getByLabelText("Billing timezone")).toBeVisible();
  expect(screen.getByLabelText("Billing timezone")).toHaveValue("");
  expect(save).not.toHaveBeenCalled();
});
