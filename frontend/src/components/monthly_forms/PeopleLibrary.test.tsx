import { cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { audienceSelection } from "./AudiencePicker";
import { PeopleLibrary } from "./PeopleLibrary";
import { planAudience, PlanHeading } from "./PlanPresentation";
import { PresetRemoval } from "./PresetRemoval";
import type { MonthlyOrganization } from "./types";
import type { Operations } from "./studio";

/** 本文件以两个团队和三名测试人员为前置，每例卸载组件及确认框。网络使用独立回调，无持久化。 */
afterEach(cleanup);
const org: MonthlyOrganization = {
  id: "test",
  name: "Example",
  permissions: ["form.write"],
  can_manage_roles: false,
  grants: [{ action: "form.write", team_ids: ["dev"] }],
  teams: [
    { id: "dev", name: "Engineering" },
    { id: "qa", name: "Quality" },
  ],
  members: ["Alex", "Iris", "Leo"].map((name, i) => ({
    id: name,
    name,
    email: name + "@example.invalid",
    team_id: i === 2 ? "qa" : "dev",
  })),
};
const selected = { specificTeams: true, individuals: true, search: "Iris" };

/** 指定人员模式只在授权团队内选择，按姓名筛选不丢失已选，空值、过期授权、越权名单不自动扩大。仅断言返回值。 */
it("limits a named roster to authorized teams and preserves checked names across search", () => {
  const draft = { team_ids: ["dev"], user_ids: ["Alex"] };
  const s = audienceSelection(org, draft, selected);
  expect(s.recipients.map((m) => m.name)).toEqual(["Alex"]);
  expect(s.matches.map((m) => m.name)).toEqual(["Iris"]);
  expect(s.invalid).toBe(false);
  for (const change of [
    { user_ids: [] },
    { team_ids: [] },
    { user_ids: ["Alex", "Leo"] },
    { team_ids: ["dev", "qa"] },
  ]) {
    expect(audienceSelection(org, { ...draft, ...change }, selected).invalid).toBe(true);
  }
  const team = audienceSelection(org, { team_ids: ["dev"] }, { ...selected, individuals: false });
  expect(team.recipients.map((p) => p.id)).toEqual(["Alex", "Iris"]);
  expect(team.invalid).toBe(false);
  expect(
    audienceSelection(org, { team_ids: [] }, { ...selected, individuals: false, specificTeams: false }).invalid,
  ).toBe(true);
});

/** 限定名单优先精确人数，其他团队仅展示可见范围，保留标题原文。传入合成表单，组件结束自动清理。 */
it("separates purpose, audience, and status without adding an all-teams label to a named list", () => {
  const draft = { status: "draft" as const, team_ids: [], user_ids: ["Alex"] };
  expect(planAudience(draft, org)).toEqual({ label: "bundlePeople", count: 1, teams: [] });
  expect(planAudience({ ...draft, user_ids: [] }, org)).toMatchObject({ label: "everyTeam" });
  expect(planAudience({ ...draft, team_ids: ["dev", "unknown"] }, org)).toEqual({
    label: "visibleScope",
    count: undefined,
    teams: ["Engineering"],
  });
  expect(planAudience({ ...draft, user_ids: [], team_ids: ["dev"] }, org).label).toEqual("dynamicTeams");
  const wholeTeam = { ...draft, user_ids: [], team_ids: ["dev"], status: "published" as const, participant_count: 0 };
  expect(planAudience(wholeTeam, org)).toMatchObject({ count: 0, label: "activeScope" });
  render(
    <I18nProvider initialLocale="zh-CN">
      <PlanHeading linked={false} title="AI 工具意向 · 仅收集" state="open" />
    </I18nProvider>,
  );
  expect(screen.getByText("AI 工具意向")).toBeVisible();
  expect(screen.getAllByText("仅收集")).toHaveLength(1);
  expect(screen.getByText("填写中")).toBeVisible();
});

/** 创建、编辑与删除仅发送模板命令。重复名称和无选择时不能保存，后台失败保留草稿，取消删除不会发请求。 */
it("retains a failed edit and sends a versioned removal only on confirmation", async () => {
  const send = vi.fn().mockResolvedValue(false);
  const data = {
    templates: [
      { kind: "audience", id: "dept", version: 2, name: "旧名单", spec: { team_ids: ["dev"], user_ids: ["Iris"] } },
      { kind: "audience", id: "all", version: 4, name: "所有研发", spec: { team_ids: ["dev"] } },
    ],
  } as Operations["data"];
  render(
    <I18nProvider initialLocale="zh-CN">
      <PeopleLibrary accessToken="local" forms={[]} org={org} data={data} send={send} refresh={vi.fn()} />
    </I18nProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "新建名单" }));
  const name = screen.getByLabelText("名单名称");
  fireEvent.change(name, { target: { value: "所有研发" } });
  expect(screen.getByRole("button", { name: "保存名单" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  fireEvent.click(screen.getAllByRole("button", { name: "编辑" })[0]);
  fireEvent.change(screen.getByLabelText("名单名称"), { target: { value: "新名单" } });
  fireEvent.click(screen.getByRole("button", { name: "保存名单" }));
  const update = {
    action: "template",
    kind: "audience",
    id: "dept",
    version: 2,
    name: "新名单",
    spec: { team_ids: ["dev"], user_ids: ["Iris"] },
  };
  await waitFor(() => expect(send).toHaveBeenCalledWith(update));
  expect(screen.getByDisplayValue("新名单")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  const remove = screen.getByRole("button", { name: "删除「旧名单」" });
  fireEvent.click(remove);
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "取消" }));
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(remove);
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "确认删除" }));
  const deletion = { action: "remove_template", kind: "audience", id: "dept", version: 2 };
  expect(send).toHaveBeenLastCalledWith(deletion);
});

/** 英文删除提示必须说明具体目标，取消不会改变已保存的模板，测试后卸载弹窗。 */
it("keeps an English deletion prompt specific to the selected item", () => {
  const remove = vi.fn();
  render(
    <I18nProvider initialLocale="en">
      <PresetRemoval name="样本 A" remove={remove} />
    </I18nProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /样本 A/ }));
  const prompt = screen.getByRole("alertdialog");
  expect(prompt).toHaveTextContent("样本 A");
  fireEvent.click(within(prompt).getByRole("button", { name: "Cancel" }));
  expect(remove).not.toHaveBeenCalled();
});
