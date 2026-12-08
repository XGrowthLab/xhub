import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "./client";
import { budgetCycleAPI, fetchBudgetCycleReport } from "./budgetCycles";
import { policy } from "../../../tests/budgetCycleFixtures";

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

/** 解码最新HTTP参数；测试辅助不记录真实凭据，afterEach移除fetch替身。 */
function sent() {
  const [url, init] = request.mock.calls.at(-1)!;
  return {
    url: String(url),
    method: init?.method,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
    headers: new Headers(init?.headers),
  };
}

/** 预览和保存使用相同严格白名单，剔除读接口字段/权限；仅模拟HTTP，不写真实预算。 */
it.each([false, true])("writes strict policy fields save=%s", async (save) => {
  const input = { ...policy(), can_manage: true, periods: [{ spend: 50 }] };
  if (save) await budgetCycleAPI.save("session", "org", input);
  else await budgetCycleAPI.preview("session", "org", input);
  expect(sent().url).toBe(`https://example.test/gw/budget-cycles${save ? "" : "/preview"}`);
  expect(sent().method).toBe(save ? "PUT" : "POST");
  expect(sent().body).toEqual({
    organization_id: "org",
    schedule: input.schedule,
    default_budget: 100,
    user_ids: ["u1"],
    overrides: [],
    revision: 2,
    enabled: true,
  });
  expect(sent().headers.get("X-Session")).toBe("Bearer session");
});

/** 查询组织范围不携带凭据URL，历史独立路径；接口返回值原样保留给页面授权。 */
it("reads view and periods within explicit organization", async () => {
  await budgetCycleAPI.view("secret", "org/a");
  expect(sent().url).toBe("https://example.test/gw/budget-cycles?organization_id=org%2Fa");
  await budgetCycleAPI.periods("secret", "org");
  expect(sent().url).toBe("https://example.test/gw/budget-cycles/periods?organization_id=org");
});

/** 当期调整发送差额/修订/幂等键，重复调用不改变正文；转回累计上限也只发送显式命令。 */
it("preserves idempotency and encodes mutation identifiers", async () => {
  const command = { amount: 25, reason: "用户原文", revision: 4, idempotency_key: "operation" };
  await budgetCycleAPI.adjust("session", "p/a", "org", command);
  const first = sent();
  expect(first.url).toBe("https://example.test/gw/budget-cycles/periods/p%2Fa/adjustments");
  await budgetCycleAPI.adjust("session", "p/a", "org", command);
  expect(sent().body).toEqual(first.body);
  await budgetCycleAPI.release("session", "u/a", "org", { max_budget: 500, reason: "停用续期" });
  expect(sent()).toMatchObject({
    url: "https://example.test/gw/budget-cycles/members/u%2Fa/release",
    body: { organization_id: "org", max_budget: 500, reason: "停用续期" },
  });
});

/** 写入失败保留字段与冲突码且不自动重试；防止错误被通用提示抹去，无真实数据变更。 */
it("preserves backend failure and never retries a mutation", async () => {
  request.mockResolvedValue(
    new Response(
      JSON.stringify({ error: { code: "budget_cycle_allocation", message: "parent capacity", param: "amount" } }),
      { status: 409 },
    ),
  );
  await expect(
    budgetCycleAPI.adjust("session", "p", "org", { amount: 2, reason: "x", revision: 1, idempotency_key: "key" }),
  ).rejects.toMatchObject({ status: 409, body: { error: { code: "budget_cycle_allocation", param: "amount" } } });
  expect(request).toHaveBeenCalledTimes(1);
});

/** 报表返回文件与快照版本，区间/语言明确、凭据只在头；历史快照每次重新HTTP请求。 */
it("downloads a report and reauthorizes snapshot downloads", async () => {
  request.mockImplementation(
    async () =>
      new Response("workbook", {
        headers: { "X-Export-ID": "export/a", "X-Export-Version": "2", "X-Export-Created-At": "2099-01-01T00:00:00Z" },
      }),
  );
  const file = await fetchBudgetCycleReport(
    "secret",
    { organization_id: "org", start: "2099-01-01T00:00:00Z", end: "2099-02-01T00:00:00Z" },
    "zh-CN",
  );
  expect(await file.blob.text()).toBe("workbook");
  expect(file).toMatchObject({ id: "export/a", version: "2", createdAt: "2099-01-01T00:00:00Z" });
  const url = new URL(sent().url);
  expect(url.searchParams.get("start")).toBe("2099-01-01T00:00:00Z");
  expect(url.searchParams.get("locale")).toBe("zh-CN");
  expect(url.href).not.toContain("secret");
  await fetchBudgetCycleReport("secret", { id: "export/a" }, "en");
  expect(sent().url).toBe("https://example.test/gw/budget-cycle-exports/export%2Fa?locale=en");
});

/** 报表失败保留JSON/纯文本原因；缺少元数据的兼容响应也不伪造版本，模拟在每例结束清理。 */
it.each(["denied", JSON.stringify({ error: { message: "not authorized", param: "organization_id" } })])(
  "preserves report error %s",
  async (body) => {
    request.mockResolvedValue(new Response(body, { status: 403 }));
    await expect(fetchBudgetCycleReport("token", { id: "exp" }, "en")).rejects.toBeInstanceOf(ApiError);
  },
);
/** 兼容没有可重下快照头的响应；文件仍可下载，但UI不会提供无效历史链接。 */
it("keeps absent export metadata empty", async () => {
  const file = await fetchBudgetCycleReport("token", { id: "exp" }, "en");
  expect(file).toMatchObject({ id: "", version: "", createdAt: "" });
});
