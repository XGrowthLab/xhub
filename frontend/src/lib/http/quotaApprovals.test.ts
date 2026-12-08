import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { quotaApprovalAPI } from "./quotaApprovals";
import { approvalPolicy, approvalDelegation } from "../../../tests/quotaApprovalFixtures";
vi.mock("./runtime", () => ({
  getRequestBaseUrl: () => "https://example.test/gw",
  getAuthHeaderName: () => "X-Session",
}));
const request = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal("fetch", request);
  request.mockImplementation(async () => new Response("{}", { headers: { "content-type": "application/json" } }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  request.mockReset();
});
/** 解码最近模拟HTTP请求；只供契约断言，清理由afterEach撤销fetch替身。 */
function sent() {
  const [url, init] = request.mock.calls.at(-1)!;
  return {
    url: String(url),
    method: init?.method,
    headers: new Headers(init?.headers),
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
}
/** 查询始终传显式组织与视图，资源编码防路径注入，token只放请求头。 */
it("reads context, lists, details and delegations with bounded routes", async () => {
  await quotaApprovalAPI.context("secret", "org/a");
  expect(sent().url).toBe("https://example.test/gw/quota-approvals/context?organization_id=org%2Fa");
  expect(sent().headers.get("X-Session")).toBe("Bearer secret");
  await quotaApprovalAPI.list("s", "org", "inbox");
  expect(sent().url).toContain("view=inbox");
  await quotaApprovalAPI.detail("s", "org", "request/a");
  expect(sent().url).toContain("/requests/request%2Fa?organization_id=org");
  await quotaApprovalAPI.delegations("s", "org");
  expect(sent().url).toContain("/delegations?organization_id=org");
});
/** 策略和代理写入只传可编辑字段，不回传名称/授权；新增与编辑使用正确HTTP方法。 */
it("writes explicit policy and delegation fields", async () => {
  await quotaApprovalAPI.policy("s", "org", approvalPolicy());
  expect(sent().body).toEqual({
    organization_id: "org",
    enabled: true,
    notifications_enabled: true,
    revision: 2,
    steps: approvalPolicy().steps,
  });
  await quotaApprovalAPI.saveDelegation("s", "org", null, approvalDelegation());
  expect(sent().method).toBe("POST");
  expect(sent().body).not.toHaveProperty("principal_name");
  expect(sent().body).not.toHaveProperty("id");
  await quotaApprovalAPI.saveDelegation("s", "org", "d/a", approvalDelegation({ enabled: false }));
  expect(sent().url).toContain("/delegations/d%2Fa");
  expect(sent().method).toBe("PUT");
  expect(sent().body.enabled).toBe(false);
});
/** 申请发送冻结周期与目标额度；本人由会话确定，不允许输入其他用户字段。 */
it("creates own requests with immutable command fields", async () => {
  await quotaApprovalAPI.create("s", "org", {
    period_id: "p",
    period_revision: 3,
    target_budget: 250,
    reason: "用户原文",
    idempotency_key: "same",
  });
  expect(sent().body).toEqual({
    organization_id: "org",
    period_id: "p",
    period_revision: 3,
    target_budget: 250,
    reason: "用户原文",
    idempotency_key: "same",
  });
});
/** 各命令精确映射路径及白名单字段，相同payload的未知失败重试保持幂等标识。 */
it.each(["approve", "reject", "withdraw", "retry", "reassign"] as const)("serializes %s command", async (command) => {
  const input = { revision: 2, idempotency_key: "same", reason: "原文", approver_id: "reviewer" };
  await quotaApprovalAPI.command("s", "org", "r/a", { command, ...input });
  expect(sent().url).toContain(`/r%2Fa/${command === "approve" || command === "reject" ? "decision" : command}`);
  expect(sent().body.idempotency_key).toBe("same");
  expect(sent().body.approver_id).toBe(command === "reassign" ? "reviewer" : undefined);
  expect(sent().body.decision).toBe(command === "approve" || command === "reject" ? command : undefined);
});
/** 后端失败保留确切code/param且不自动重试；无真实数据写入，fetch替身结束清理。 */
it("preserves errors and never retries mutations", async () => {
  request.mockResolvedValue(
    new Response(
      JSON.stringify({ error: { code: "quota_approval_stale", param: "period_revision", message: "stale" } }),
      { status: 409 },
    ),
  );
  await expect(
    quotaApprovalAPI.command("s", "org", "r", { command: "approve", revision: 1, reason: "", idempotency_key: "k" }),
  ).rejects.toMatchObject({ status: 409, body: { error: { code: "quota_approval_stale", param: "period_revision" } } });
  expect(request).toHaveBeenCalledTimes(1);
});
