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

/** 验证无有效负责人、本人审批以及无适用节点分别给出可操作提示，原始错误不透出。由 afterEach 清理渲染。 */
it.each([
  ["quota_approval_no_approver", "reviewers", "团队负责人"],
  ["quota_approval_no_approver", "steps", "触发条件"],
  ["quota_approval_self_review", "reviewers", "不能审批自己的申请"],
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
