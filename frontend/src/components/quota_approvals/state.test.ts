import { translate } from "@/i18n/translate";
import { monthlyActions } from "@/components/monthly_forms/types";
import { describe, expect, it } from "vitest";
import { approvalPolicy, approvalDelegation } from "../../../tests/quotaApprovalFixtures";
import {
  quotaUniqueMembers,
  quotaDelegationStatus,
  parseQuotaTarget,
  validQuotaPolicy,
  quotaUTCDate,
  validQuotaDelegation,
  quotaDeepLink,
  quotaNotification,
} from "./state";

describe("quota approval deterministic boundaries", () => {
  /** 目标金额正常/空白/非有限/不增额均确定处理；纯函数无数据写入，不需要清理。 */
  it.each([
    ["125.5", 125.5],
    ["0", null],
    ["100", null],
    [" ", null],
    ["NaN", null],
    ["Infinity", null],
    ["1e13", null],
  ])("validates target %s", (value, expected) => {
    expect(parseQuotaTarget(String(value), 100)).toBe(expected);
  });
  /** 规则必须完整、首节点always、唯一节点；输入不可变，所有畸形边界均不通过。 */
  it("checks policy structure", () => {
    const policy = approvalPolicy();
    expect(validQuotaPolicy(policy)).toBe(true);
    expect(validQuotaPolicy({ ...policy, steps: [] })).toBe(false);
    for (const patch of [
      { when: "gt" as const },
      { id: "" },
      { name: " " },
      { threshold: NaN },
      { threshold: -1 },
      { approver_id: "" },
    ])
      expect(validQuotaPolicy({ ...policy, steps: [{ ...policy.steps[0], ...patch }] })).toBe(false);
    expect(validQuotaPolicy({ ...policy, steps: [...policy.steps, ...policy.steps] })).toBe(false);
    expect(
      validQuotaPolicy({ ...policy, steps: [{ ...policy.steps[0], approver_type: "team_admin", approver_id: "" }] }),
    ).toBe(true);
  });
  /** UTC输入不取浏览器本地时区；空值及非法日期不能成为发往后台的期限。 */
  it("parses explicit UTC dates", () => {
    expect(quotaUTCDate("2099-01-01T12:30")).toBe("2099-01-01T12:30:00.000Z");
    expect(quotaUTCDate("2099-01-01T12:30Z")).toBe("2099-01-01T12:30:00.000Z");
    expect(quotaUTCDate("")).toBe("");
    expect(quotaUTCDate("not-a-date")).toBe("");
  });
  /** 代理不允许本人、倒置日期、超过366天或未选团队的范围；纯函数不产生授权。 */
  it("validates finite delegation boundaries", () => {
    const input = approvalDelegation();
    expect(validQuotaDelegation(input)).toBe(true);
    for (const patch of [
      { principal_id: "" },
      { delegate_id: "reviewer" },
      { starts_at: "bad" },
      { ends_at: input.starts_at },
      { ends_at: "2101-01-01T00:00:00Z" },
      { team_ids: ["__select_team__"] },
    ])
      expect(validQuotaDelegation({ ...input, ...patch })).toBe(false);
  });
  /** 链接只读取短标识和固定页签；过长定位丢弃，实际读取还需后台鉴权。 */
  it("parses bounded deep links", () => {
    expect(quotaDeepLink("?view=approvals&organization_id=o%2Fx&request_id=r")).toEqual({
      approvals: true,
      organizationID: "o/x",
      requestID: "r",
    });
    expect(quotaDeepLink("?view=other&organization_id=" + "x".repeat(257) + "&request_id=" + "r".repeat(257))).toEqual({
      approvals: false,
      organizationID: "",
      requestID: "",
    });
  });
  /** 消息数据仅接收白名单事件状态，不使用攻击者提供的链接；畸形数据不生成审批入口。 */
  it("validates notification identifiers and events", () => {
    const data = {
      organization_id: "org",
      request_id: "request",
      event: "pending",
      status: "pending",
      url: "https://evil.test",
    };
    expect(quotaNotification(data)).toEqual({
      organizationID: "org",
      requestID: "request",
      event: "pending",
      status: "pending",
    });
    for (const patch of [
      { organization_id: "" },
      { request_id: 1 },
      { event: "unknown" },
      { status: "approved" },
      { organization_id: "x".repeat(257) },
    ])
      expect(quotaNotification({ ...data, ...patch })).toBeNull();
  });
});

/** 审批五个独立权限均在角色目录和双语文案中存在；模板名不参与授权，纯数据测试无清理。 */
it("translates every independent approval role action", () => {
  for (const action of [
    "quota.request",
    "quota.review",
    "quota.configure",
    "quota.delegate",
    "quota.reassign",
  ] as const) {
    expect(monthlyActions).toContain(action);
    const key = `monthlyForms.permission.${action.replace(".", "_")}`;
    expect(translate("en", key)).not.toBe(key);
    expect(translate("zh-CN", key)).not.toBe(key);
    expect(translate("en", key)).not.toBe(translate("zh-CN", key));
  }
});

/** 同一个负责人跨团队只保留一个候选，顺序和不同人员保留；不改变输入引用或扩张范围。 */
it("deduplicates multi-team approvers without mixing identities", () => {
  const first = { id: "u", name: "Leader", email: "leader@example.com", team_id: "team1" };
  const members = [first, { ...first, team_id: "team2" }, { id: "v", name: "Other", email: "v@example.com" }];
  expect(quotaUniqueMembers(members)).toEqual([first, members[2]]);
  expect(members).toHaveLength(3);
});
/** 显式查询时点判断代理的前后边界，截止时不再有效，关闭覆盖时间状态；纯函数不使用隐式时钟。 */
it("labels delegation status at the query timestamp", () => {
  const item = approvalDelegation();
  expect(quotaDelegationStatus(item, Date.parse(item.starts_at))).toBe("active");
  expect(quotaDelegationStatus(item, Date.parse(item.ends_at))).toBe("inactive");
  expect(quotaDelegationStatus(item, Date.parse(item.starts_at) - 1)).toBe("inactive");
  expect(quotaDelegationStatus({ ...item, enabled: false }, Date.parse(item.starts_at))).toBe("revoked");
});
