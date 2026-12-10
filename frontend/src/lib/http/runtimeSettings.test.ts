import { afterEach, expect, it, vi } from "vitest";
import { getRuntimeSettings, saveRuntimeSettings } from "./runtimeSettings";

vi.mock("./runtime", () => ({
  getRequestBaseUrl: () => "/gw",
  getAuthHeaderName: () => "Authorization",
  getAuthToken: () => "runtime-session-fixture",
}));
afterEach(() => vi.unstubAllGlobals());

/** 验证管理读取与完整保存使用运行时认证和同源路径，null 不丢失；仅 fetch 边界替身，结束恢复全局。 */
it("reads and replaces runtime settings with authentication", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ stored: true }), { status: 200 }));
  vi.stubGlobal("fetch", fetcher);
  expect(await getRuntimeSettings()).toEqual({ stored: true });
  expect(fetcher).toHaveBeenCalledWith(
    "/gw/admin/runtime-settings",
    expect.objectContaining({
      method: "GET",
      headers: expect.objectContaining({ Authorization: "Bearer runtime-session-fixture" }),
    }),
  );
  fetcher.mockResolvedValue(new Response(JSON.stringify({ stored: true }), { status: 200 }));
  const body = { retry_policy: null, usage_spool_max_bytes: 2 ** 31 };
  await saveRuntimeSettings(body);
  expect(fetcher).toHaveBeenLastCalledWith(
    "/gw/admin/runtime-settings",
    expect.objectContaining({ method: "PUT", body: JSON.stringify(body) }),
  );
});

/** 验证权限和存储失败向页面传播，不伪造成功或重试写入；夹具无外部资源，恢复 fetch。 */
it("propagates rejected reads and writes without retries", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify({ error: { message: "denied" } }), { status: 403 }));
  vi.stubGlobal("fetch", fetcher);
  await expect(getRuntimeSettings()).rejects.toMatchObject({ status: 403 });
  fetcher.mockResolvedValue(
    new Response(JSON.stringify({ error: { message: "runtimeSettings.unavailable" } }), { status: 503 }),
  );
  await expect(saveRuntimeSettings({ retry_policy: null, usage_spool_max_bytes: null })).rejects.toMatchObject({
    status: 503,
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
