import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import { MonthlyErrorNotice, MonthlySelect, saveMonthlyDownload } from "./MonthlyControls";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** 验证未知接口错误保留诊断正文，而已知资源上限双语可读；无网络请求，组件与语言状态每例清理。 */
it.each(["en", "zh-CN"] as const)("shows an explicit participant-limit error in %s", (locale) => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  render(
    <I18nProvider initialLocale={locale}>
      <MonthlyErrorNotice
        error={new ApiError("limit", 400, { error: { code: "monthly_participant_limit", param: "team_ids" } })}
      />
    </I18nProvider>,
  );
  expect(
    screen.getByText(
      locale === "en"
        ? "This form has too many participants. Select a smaller team scope."
        : "本表单的参与人数超出上限，请缩小团队范围。",
    ),
  ).toBeVisible();
  expect(screen.getByText(locale === "en" ? "Field: team_ids" : "字段：team_ids")).toBeVisible();
});

/** 额度不足接口只返回错误类型和字段。验证两种语言均给出解决办法且不显示金额占位符，渲染由 afterEach 清理。 */
it.each(["en", "zh-CN"] as const)("explains a team shortfall without a missing amount in %s", (locale) => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  render(
    <I18nProvider initialLocale={locale}>
      <MonthlyErrorNotice
        error={new ApiError("raw", 409, { error: { code: "budget_cycle_allocation", param: "pool" } })}
      />
    </I18nProvider>,
  );
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent(locale === "en" ? /Reduce the amount/ : /减少金额或申请团队提额/);
  expect(alert).not.toHaveTextContent("{n}");
});

/** 验证未知错误不会被笼统文案吞掉；参数保留实际失败原因，卸载组件即可清理。 */
it("keeps an unknown server diagnostic visible", () => {
  render(
    <I18nProvider initialLocale="en">
      <MonthlyErrorNotice error={new ApiError("Gateway timed out at report generation", 502, {})} />
    </I18nProvider>,
  );
  expect(screen.getByText("Gateway timed out at report generation")).toBeVisible();
});

/** 验证下载成功或点击失败后均回收临时 Blob URL 和链接；模拟浏览器点击，不生成真实文件或残留 DOM。 */
it.each([false, true])("cleans up a temporary download even when click fails=%s", (fails) => {
  const created = vi.fn(() => "blob:monthly-report");
  const revoked = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = created;
      static revokeObjectURL = revoked;
    },
  );
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockClear()
    .mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("monthly.xlsx");
      expect(this.href).toBe("blob:monthly-report");
      if (fails) throw new Error("Download interrupted");
    });
  const file = { blob: new Blob(["report"]), filename: "monthly.xlsx" };
  if (fails) expect(() => saveMonthlyDownload(file)).toThrow("Download interrupted");
  else saveMonthlyDownload(file);
  expect(created).toHaveBeenCalledExactlyOnceWith(file.blob);
  expect(revoked).toHaveBeenCalledExactlyOnceWith("blob:monthly-report");
  expect(click).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});

/** 装载服务端拒绝补录时返回的真实错误码。过早、过晚都提示适用窗口，不能误导为员工尚不可填，组件统一卸载。 */
it.each(["en", "zh-CN"] as const)("explains the correction window in %s", (locale) => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  const err = new ApiError("window", 409, { error: { code: "monthly_supplement_closed", param: "closes_at" } });
  render(
    <I18nProvider initialLocale={locale}>
      <MonthlyErrorNotice error={err} />
    </I18nProvider>,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(
    locale === "en" ? /Request a plan change/ : /生效后的改选需提交申请/,
  );
});

/** 验证旧接口未提供节点时仍按错误类别给出操作建议，不推断具体失效人或暴露技术字段。由 afterEach 清理渲染。 */
it.each([
  ["quota_approval_no_approver", "reviewers", "审批人配置"],
  ["quota_approval_no_approver", "steps", "添加审批节点"],
  ["quota_approval_self_review", "reviewers", "当前节点不允许申请人自审"],
])("explains workflow setup failures %s.%s", (code, param, expected) => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  render(
    <I18nProvider initialLocale="zh-CN">
      <MonthlyErrorNotice error={new ApiError("raw", 409, { error: { code, param } })} />
    </I18nProvider>,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(expected);
});
/** 验证动效外壳不干预原生表单。使用禁用项和长标题，选中有效项只回调一次；
 * 禁用后键盘和点击均不能更改提交值，测试后由 afterEach 清理 DOM。 */
it("keeps the native picker value and disabled behavior while animating", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  const view = render(
    <form>
      <label>
        期次
        <MonthlySelect name="period" defaultValue="first" onChange={onChange}>
          <option value="first">本期</option>
          <option value="disabled" disabled>
            不可选择
          </option>
          <option value="next">2027-01 · 研发团队 · 下期 AI 方案 · 填写中</option>
        </MonthlySelect>
      </label>
    </form>,
  );
  const pick = screen.getByRole("combobox", { name: "期次" });
  await user.selectOptions(pick, "disabled");
  expect(onChange).not.toHaveBeenCalled();
  await user.selectOptions(pick, "next");
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(new FormData(pick.closest("form")!).get("period")).toBe("next");
  view.rerender(
    <MonthlySelect aria-label="期次" disabled value="next" onChange={onChange}>
      <option value="first">本期</option>
      <option value="next">下期</option>
    </MonthlySelect>,
  );
  const disabled = screen.getByRole("combobox", { name: "期次" });
  await user.selectOptions(disabled, "first");
  await user.tab();
  expect(disabled).not.toHaveFocus();
  expect(disabled).toHaveValue("next");
  expect(onChange).toHaveBeenCalledTimes(1);
});

/** 使用真实字段结构验证多节点、同名复核人、隐藏姓名、组织负责人不足与自审排除提示。
 * 保留中英文用户输入和原始序号，不暴露响应中的内部编号。无网络调用，测试结束统一卸载。 */
it.each(["zh-CN", "en"] as const)("locates every rejected step and reviewer in %s", (locale) => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  const zh = locale === "zh-CN";
  const steps = [
    {
      step: 2,
      name: "财务复核",
      mode: "all",
      source: "named",
      matched: 4,
      invalid: [
        { position: 1, name: "郑经理", reason: "expired" },
        { position: 2, name: "郑经理", reason: "outside_scope" },
        { position: 3, reason: "not_member", id: "secret-id" },
        { position: 4, reason: "inactive", email: "hidden@example.invalid" },
      ],
    },
    { step: 4, name: "Manager", mode: "single", source: "lead", matched: 2 },
    { step: 5, name: "Admin", mode: "any", source: "org_admin", matched: 1, excluded_self: true },
    { step: 7, name: "Missing", mode: "single", source: "lead", matched: 0 },
    { step: 8, name: "本人", mode: "single", source: "org_admin", matched: 0, excluded_self: true },
  ];
  const error = new ApiError("internal error", 409, {
    error: {
      code: "quota_approval_no_approver",
      param: "reviewers",
      review_path: { flow_name: "Approval 100% 复核", steps },
    },
  });
  render(
    <I18nProvider initialLocale={locale}>
      <MonthlyErrorNotice error={error} />
    </I18nProvider>,
  );
  const notice = screen.getByRole("alert");
  expect(notice).toHaveTextContent("Approval 100% 复核");
  expect(notice).toHaveTextContent(zh ? "第 2 步「财务复核」" : "Step 2 “财务复核”");
  expect(notice).toHaveTextContent(zh ? /第 1 位审批人「郑经理」.*已到期/ : /Reviewer 1 “郑经理”.*expired/);
  expect(notice).toHaveTextContent(
    zh ? /第 2 位审批人「郑经理」.*不包括当前团队/ : /Reviewer 2 “郑经理”.*does not cover this team/,
  );
  expect(notice).toHaveTextContent(zh ? /第 3 位审批人不在当前组织/ : /Reviewer 3 is not an active member/);
  expect(notice).toHaveTextContent(zh ? /第 4 位审批人的账号已停用/ : /Reviewer 4 has an inactive account/);
  expect(notice).toHaveTextContent(zh ? /第 4 步.*匹配到 2 人.*只能有 1 人/ : /Step 4.*2 people matched.*exactly one/);
  expect(notice).toHaveTextContent(
    zh ? /第 5 步.*只匹配到 1 人.*至少需要 2 人.*未计入/ : /Step 5.*Only 1 person matched.*at least two.*excluded/,
  );
  expect(notice).toHaveTextContent(zh ? "当前团队没有负责人" : "This team has no lead");
  expect(notice).toHaveTextContent(zh ? "只匹配到申请人" : "Only the applicant matched");
  expect(notice).not.toHaveTextContent(/internal error|secret-id|hidden@|代理期限|monthlyForms\.|outside_scope/);
});

/** 单人审批通过可见姓名定位；动态角色无人、未授权与本人不能自审分别解释。未披露姓名仅显示席位号，卸载后无副作用。 */
it.each([
  ["org_admin", "empty", "当前组织没有组织管理员"],
  ["named", "empty", "此节点未指定审批人"],
  ["named", "self", "「陈主管」是申请人，此节点不允许自审"],
  ["lead", "missing_permission", "「陈主管」缺少「办理分派的审批」权限"],
])("explains the source %s and reason %s", (source, reason, message) => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  const step = {
    step: 3,
    name: "确认额度",
    mode: "single",
    source,
    matched: reason === "empty" ? 0 : 1,
    invalid: reason === "empty" ? undefined : [{ position: 1, name: "陈主管", reason }],
  };
  const code = reason === "self" ? "quota_approval_self_review" : "quota_approval_no_approver";
  render(
    <I18nProvider initialLocale="zh-CN">
      <MonthlyErrorNotice
        error={
          new ApiError("internal", reason === "self" ? 403 : 409, {
            error: { code, param: "reviewers", review_path: { flow_name: "批准", steps: [step] } },
          })
        }
      />
    </I18nProvider>,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(message);
});

/** 不信任旧代理或未升级接口的异常字段，未知原因不能作为翻译键或渲染原始响应。模拟输入不发请求，统一清理 DOM。 */
it.each([
  { steps: [] },
  { steps: [null] },
  { steps: [{ step: 1, name: "secret", mode: "single", source: "named", matched: 1 }] },
  {
    steps: [
      {
        step: 1,
        name: "secret",
        mode: "single",
        source: "named",
        matched: 1,
        invalid: [{ position: 2, reason: "expired" }],
      },
    ],
  },
  {
    steps: [
      {
        step: 1,
        name: "secret",
        mode: "single",
        source: "named",
        matched: 1,
        invalid: [{ position: 1, reason: "unknown", name: "secret" }],
      },
    ],
  },
])("falls back safely for malformed review details %#", ({ steps }) => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  const error = new ApiError("secret", 409, {
    error: { code: "quota_approval_no_approver", param: "reviewers", review_path: { flow_name: "secret", steps } },
  });
  render(
    <I18nProvider initialLocale="en">
      <MonthlyErrorNotice error={error} />
    </I18nProvider>,
  );
  expect(screen.getByRole("alert")).toHaveTextContent("The reviewers do not meet the workflow requirements");
  expect(screen.getByRole("alert")).not.toHaveTextContent(/secret|monthlyForms\.|delegation/);
});
