import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "./client";
import { monthlyAPI, fetchMonthlyReport, formInput } from "./monthlyForms";
import { getRequestBaseUrl } from "./runtime";
import type { MonthlyForm, MonthlyRole } from "@/components/monthly_forms/types";

vi.mock("./runtime", () => ({
  getRequestBaseUrl: vi.fn(() => "https://example.test/gw"),
  getAuthHeaderName: () => "X-Session",
}));
const request = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal("fetch", request);
  request.mockImplementation(async () => new Response("{}", { headers: { "content-type": "application/json" } }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(getRequestBaseUrl).mockReset();
  request.mockReset();
});

const config = {
  title: "自定义 Choice",
  description: "Original",
  month: "2027-01",
  timezone: "Asia/Shanghai",
  opens_at: "2026-12-26T16:00:00Z",
  closes_at: "2026-12-31T16:00:00Z",
  period_start: "2026-12-31T16:00:00Z",
  period_end: "2027-01-31T16:00:00Z",
  options: [{ id: "a", label: "Company 公司", amount_usd: 1000 }],
  default_option_id: "a",
  team_ids: ["team-1"],
  user_ids: ["member-1"],
  revision: 3,
};
const form: MonthlyForm = {
  ...config,
  id: "f/a",
  organization_id: "org-1",
  status: "draft",
  permissions: ["form.write"],
  participant_count: 12,
};
const role: MonthlyRole = {
  id: "r/a",
  organization_id: "org-1",
  name: "Finance 财务",
  grants: [{ action: "entry.read", team_ids: ["team-1"] }],
  user_ids: ["member-1"],
  revision: 4,
};

/** 读取最近的真实 HTTP 请求参数；纯测试辅助，返回解码正文/路径/头，afterEach 清理 fetch 模拟。 */
function lastRequest() {
  const [url, init] = request.mock.calls.at(-1)!;
  return {
    url: String(url),
    method: init?.method,
    headers: new Headers(init?.headers),
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
}

/** 验证新建和编辑的 DTO 白名单：读取对象中的状态、权限等不可回传，更新不带所属组织且保留成员范围；无真实写库。 */
it.each([false, true])("saves a strict form input when editing=%s", async (editing) => {
  await monthlyAPI.saveForm("session", { ...form, id: editing ? form.id : undefined });
  const sent = lastRequest();
  expect(sent.url).toBe(`https://example.test/gw/monthly-forms${editing ? "/f%2Fa" : ""}`);
  expect(sent.method).toBe(editing ? "PUT" : "POST");
  expect(sent.body).toEqual(editing ? config : { ...config, organization_id: "org-1" });
  expect(sent.headers.get("X-Session")).toBe("Bearer session");
});

/** 验证角色创建、编辑与复制都不隐式授予成员；只发送定义字段，复制修订为零，完成后清理模拟请求。 */
it.each(["create", "edit", "copy"] as const)("writes a strict role definition for %s", async (operation) => {
  const input = { ...role, id: operation === "edit" ? role.id : undefined, revision: operation === "edit" ? 4 : 0 };
  await monthlyAPI.saveRole("session", input);
  const sent = lastRequest();
  expect(sent.method).toBe(operation === "edit" ? "PUT" : "POST");
  const expectedRole = {
    organization_id: "org-1",
    name: role.name,
    grants: role.grants,
    revision: input.revision,
  };
  expect(sent.body).toEqual(expectedRole);
  expect(sent.body).not.toHaveProperty("user_ids");
  expect(sent.body).not.toHaveProperty("id");
});

/** 验证资源路径编码及所有写入携带实际修订；补录不会混入员工身份字段，授权单独操作；无真实权限改变。 */
it("sends revisions and organization scope on explicit mutations", async () => {
  await monthlyAPI.publish("session", "f/a", 3);
  expect(lastRequest()).toMatchObject({
    url: "https://example.test/gw/monthly-forms/f%2Fa/publish",
    body: { revision: 3 },
  });
  await monthlyAPI.publish("session", "f/a", 4, "people-digest");
  expect(lastRequest().body).toEqual({ revision: 4, audience_key: "people-digest" });
  const fallback = {
    action: "set_default",
    revision: 4,
    reason: "Default for missing responses",
    default_option_id: "a",
  };
  await monthlyAPI.lifecycle("session", "f/a", fallback);
  expect(lastRequest()).toMatchObject({ url: "https://example.test/gw/monthly-forms/f%2Fa/lifecycle", body: fallback });
  await monthlyAPI.respond("session", "f/a", "a", 2);
  expect(lastRequest()).toMatchObject({ body: { option_id: "a", revision: 2 } });
  await monthlyAPI.supplement("session", "f/a", "u/a", { option_id: "a", revision: 5, reason: "HR confirmed" });
  expect(lastRequest()).toMatchObject({
    url: "https://example.test/gw/monthly-forms/f%2Fa/entries/u%2Fa",
    body: { option_id: "a", revision: 5, reason: "HR confirmed" },
  });
  await monthlyAPI.roleMembers("session", "r/a", { user_ids: ["u/a"], revision: 7, organization_id: "org-1" });
  expect(lastRequest()).toMatchObject({
    url: "https://example.test/gw/monthly-roles/r%2Fa/members",
    body: { user_ids: ["u/a"], revision: 7, organization_id: "org-1" },
  });
  await monthlyAPI.deleteRole("session", "r/a", "org-1", 8);
  const deletion = lastRequest();
  expect(deletion.method).toBe("DELETE");
  expect(new URL(deletion.url).searchParams.get("revision")).toBe("8");
  expect(new URL(deletion.url).searchParams.get("organization_id")).toBe("org-1");
});

/** 验证列表在同域根地址与管理页同名时走网关。两种视图均保留组织参数和会话头；
 * 已有代理前缀、子路径与异域网关不能重复拼接或改变目标。每例结束后还原浏览器及请求替身。 */
it.each([
  ["https://console.test", "https://console.test/gw/monthly-forms"],
  ["https://console.test/", "https://console.test/gw/monthly-forms"],
  ["https://CONSOLE.test:443", "https://console.test/gw/monthly-forms"],
  ["", "https://console.test/gw/monthly-forms"],
  ["/gw", "https://console.test/gw/monthly-forms"],
  ["https://console.test/gw", "https://console.test/gw/monthly-forms"],
  ["https://console.test/team", "https://console.test/team/monthly-forms"],
  ["https://console.test:4000", "https://console.test:4000/monthly-forms"],
  ["https://api.test", "https://api.test/monthly-forms"],
])("routes both monthly lists for %s without changing scope", async (base, expected) => {
  const origin = "https://console.test";
  vi.stubGlobal("window", { location: { origin } });
  vi.mocked(getRequestBaseUrl).mockReturnValue(base);
  for (const mine of [true, false]) {
    await monthlyAPI.forms("session", "org+1", mine);
    const sent = lastRequest();
    expect(new URL(sent.url, origin).href).toBe(`${expected}?organization_id=org%2B1&mine=${mine}`);
    expect(sent.headers.get("X-Session")).toBe("Bearer session");
  }
});

/** 验证本次读取使用最新网关，切换时不向错误地址发送会话。切换至无效地址后应在请求前失败，
 * 同域非列表请求仍保持原地址。用例结束后还原环境，不访问真实网络。 */
it("rechecks the selected gateway without moving other reads or sending to invalid URLs", async () => {
  const origin = "https://console.test";
  vi.stubGlobal("window", { location: { origin } });
  vi.mocked(getRequestBaseUrl).mockReturnValue(origin);
  await monthlyAPI.context("session");
  expect(lastRequest().url).toBe(`${origin}/monthly-forms/context`);
  await monthlyAPI.forms("session", "org", true);
  expect(lastRequest().url).toBe("/gw/monthly-forms?organization_id=org&mine=true");
  vi.mocked(getRequestBaseUrl).mockReturnValue("https://api.test");
  await monthlyAPI.forms("session", "org", false);
  expect(lastRequest().url).toBe("https://api.test/monthly-forms?organization_id=org&mine=false");
  vi.mocked(getRequestBaseUrl).mockReturnValue("https://[");
  await expect(monthlyAPI.forms("session", "org", false)).rejects.toThrow(TypeError);
  expect(request).toHaveBeenCalledTimes(3);
});

/** 验证同域列表缺少权限时透传原状态，禁止换路径重试或把错误当作空表单；请求和环境由 afterEach 还原。 */
it("preserves a real access denial without falling back to the page", async () => {
  vi.stubGlobal("window", { location: { origin: "https://console.test" } });
  vi.mocked(getRequestBaseUrl).mockReturnValue("https://console.test");
  request.mockResolvedValueOnce(new Response('{"error":{"message":"Forbidden"}}', { status: 403 }));
  await expect(monthlyAPI.forms("session", "org", false)).rejects.toMatchObject({ status: 403 });
  expect(request).toHaveBeenCalledTimes(1);
  expect(lastRequest().url).toContain("/gw/monthly-forms?");
});

/** 侧栏请求只取登录者的授权范围，不带员工或组织猜测值；拒绝后不得退回全量上下文。每次测试清理 fetch。 */
it("fetches lightweight navigation without falling back to the full organization directory", async () => {
  await monthlyAPI.navigation("private-session");
  const link = new URL(lastRequest().url);
  expect(link.pathname).toMatch(/\/monthly-forms\/context$/);
  expect(link.search).toBe("?view=navigation");
  expect(lastRequest().url).not.toContain("private-session");
  request.mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
  await expect(monthlyAPI.navigation("private-session")).rejects.toMatchObject({ status: 403 });
  expect(request).toHaveBeenCalledTimes(2);
});

/** 验证只读接口保留组织和本人过滤，不把会话放入 URL；各接口返回 JSON 正常解析且不写数据。 */
it("scopes all resource reads and never puts credentials in the URL", async () => {
  await monthlyAPI.context("private-session");
  await monthlyAPI.forms("private-session", "org+1", true);
  expect(new URL(lastRequest().url).searchParams.get("organization_id")).toBe("org+1");
  expect(new URL(lastRequest().url).searchParams.get("mine")).toBe("true");
  await monthlyAPI.detail("private-session", "f/a");
  expect(lastRequest().url).toMatch(/\/monthly-forms\/f%2Fa$/);
  await monthlyAPI.entries("private-session", "f/a");
  expect(lastRequest().url).toMatch(/\/monthly-forms\/f%2Fa\/entries$/);
  await monthlyAPI.roles("private-session", "org+1");
  expect(new URL(lastRequest().url).searchParams.get("organization_id")).toBe("org+1");
  for (const [url] of request.mock.calls) expect(String(url)).not.toContain("private-session");
});

/** 验证导出传递语言和报表类型，并返回实际二进制；凭据只在授权头，模拟内容无需文件清理。 */
it.each(["choices", "usage"] as const)("downloads a %s report with authenticated locale", async (kind) => {
  request.mockResolvedValueOnce(new Response(new Uint8Array([80, 75, 3, 4])));
  const result = await fetchMonthlyReport("private-session", "f-1", kind, "zh-CN");
  const sent = lastRequest();
  expect(sent.url).toBe(`https://example.test/gw/monthly-forms/f-1/export?kind=${kind}&locale=zh-CN`);
  expect(sent.headers.get("X-Session")).toBe("Bearer private-session");
  expect(result.filename).toBe(`monthly-${kind}-f-1.xlsx`);
  expect(new Uint8Array(await result.blob.arrayBuffer())).toEqual(new Uint8Array([80, 75, 3, 4]));
});

/** 验证 JSON 失败保留字段诊断，非 JSON 失败保留响应正文；不得生成看似成功的空报表，无真实下载。 */
it.each([
  JSON.stringify({ error: { code: "monthly_forbidden", message: "No export access", param: "usage.export" } }),
  "upstream unavailable",
])("rejects export failure without masking its cause: %s", async (raw) => {
  request.mockResolvedValueOnce(new Response(raw, { status: 403 }));
  try {
    await fetchMonthlyReport("session", "f-1", "usage", "en");
    throw new Error("expected rejection");
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    expect((error as ApiError).body).toEqual(raw.startsWith("{") ? JSON.parse(raw) : raw);
  }
});

/** 筛选导出以 POST 正文传名单，空范围也不应降级为全量 GET。校验失败保留服务端错误，测试后统一回收模拟请求。 */
it("does not expose filtered member IDs in the URL or fall back to a full export", async () => {
  request.mockResolvedValueOnce(new Response("file"));
  await fetchMonthlyReport("session", "f", "choices", { locale: "zh-CN", members: ["limited-id"] });
  expect(lastRequest().url).not.toContain("limited-id");
  expect(lastRequest()).toMatchObject({ method: "POST", body: { user_ids: ["limited-id"] } });
  request.mockResolvedValueOnce(new Response("denied", { status: 403 }));
  await expect(fetchMonthlyReport("session", "f", "choices", { locale: "en", members: [] })).rejects.toBeInstanceOf(
    ApiError,
  );
  expect(lastRequest()).toMatchObject({ method: "POST", body: { user_ids: [] } });
  expect(request).toHaveBeenCalledTimes(2);
});

/** 使用原始草稿检查手填日期标记只传给带选项组的旧版方案。独立问卷与自然月不得混入，纯转换无需清理。 */
it("only opts into direct dates on explicit legacy plan bindings", () => {
  const draft = { ...form, studio: true, linked: false, direct_window: true };
  expect(formInput(draft)).not.toHaveProperty("direct_window");
  expect(formInput({ ...draft, plan_id: "A", quota_month: "2027-01" })).not.toHaveProperty("direct_window");
  expect(formInput({ ...draft, plan_id: "A" })).toMatchObject({ direct_window: true, plan_id: "A", title: form.title });
});

/** 检查删除只按表单编号和确认时的版本调用状态接口，正文不混入其他草稿字段。模拟请求随测试重置。 */
it("deletes a draft with the confirmed revision only", async () => {
  await monthlyAPI.deleteDraft("session", "f/a", 3);
  expect(lastRequest()).toMatchObject({
    url: "https://example.test/gw/monthly-forms/f%2Fa/lifecycle",
    method: "POST",
    body: { action: "delete_draft", revision: 3 },
  });
});
