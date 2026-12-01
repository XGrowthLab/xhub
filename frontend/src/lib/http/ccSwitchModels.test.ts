import { afterEach, expect, it, vi } from "vitest";
import { ccSwitchModels } from "./ccSwitchModels";

afterEach(() => vi.unstubAllGlobals());

/** 前置隔离 fetch，确认密钥只在 Authorization 中，使用记录 ID、不缓存且禁止重定向；测试结束恢复全局。 */
it("binds discovery to the selected key without credentials in the URL", async () => {
  const data = [{ id: "usable" }];
  const fetch = vi.fn().mockResolvedValue(Response.json({ data, key_id: "entry-id" }));
  vi.stubGlobal("fetch", fetch);
  const { signal } = new AbortController();
  expect(await ccSwitchModels("https://gateway.example.test/gw", "entry-id", "sk-fixture", signal)).toEqual(data);
  const options = {
    method: "GET", headers: { Authorization: "Bearer sk-fixture", "Content-Type": "application/json" },
    credentials: "omit", signal, redirect: "error", cache: "no-store",
  };
  expect(fetch).toHaveBeenCalledWith("https://gateway.example.test/gw/model/available?key_id=entry-id", options);
});

/** 拒绝缺少校验回显字段或回显其他密钥的成功响应，避免控制台先升级时绕过绑定。结束恢复全局替身。 */
it.each([undefined, "other-id"])("rejects a response without a matching key ID", async (id) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ data: [], key_id: id })));
  await expect(ccSwitchModels("https://gateway.example.test", "entry-id", "sk-fixture", new AbortController().signal))
    .rejects.toThrow("Missing key validation");
});

/** 前置无效密钥响应，直接返回失败给导入表单而不降级到匿名发现；测试结束恢复全局。 */
it("propagates invalid credential status", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: { message: "invalid" } }, { status: 401 })));
  await expect(ccSwitchModels("https://gateway.example.test", "id", "wrong", new AbortController().signal))
    .rejects.toMatchObject({ status: 401 });
});
