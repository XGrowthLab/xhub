import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

for (const platform of ["newapi", "sub2api"] as const) {
  /** 用本地真实HTTP账单服务验证来源创建、最小授权、范围保存、双语版本及失败恢复；不mock XHub。
   * 两个平台分别运行，无凭据不得成功或出站；普通验证不读账号/推理Key接口。
   * finally删除来源与供应商、关闭本地服务，运行器回收隔离schema，不使用真实外部凭据。 */
  test(`${platform} source onboarding separates billing access from scope and verification`, async ({ page }) => {
    const suffix = `${platform}-${Date.now()}`;
    const names = [`onboarding-${suffix}`, `unselected-${suffix}`];
    const billingPath = platform === "newapi" ? "/api/log/self" : "/api/v1/usage";
    const versionPath = platform === "newapi" ? "/api/status" : "/api/v1/settings/public";
    const expectedVersion = platform === "newapi" ? "v1.0.0-rc.52" : "0.2.27";
    let version = expectedVersion;
    let noSamples = false;
    let unauthorized = false;
    const requests: { path: string; authorization?: string }[] = [];
    const upstream = createServer((request, response) => {
      request.resume();
      const path = new URL(request.url || "/", "http://localhost").pathname;
      requests.push({ path, authorization: request.headers.authorization });
      response.setHeader("Content-Type", "application/json");
      if (path === versionPath) {
        // 自报版本只能走匿名公开接口，带账单授权则明确拒绝，避免测试漏检凭据外送。
        response.writeHead(request.headers.authorization ? 403 : 200);
        response.end(
          JSON.stringify({ success: true, code: 0, data: { ...(version ? { version } : {}), quota_per_unit: 500000 } }),
        );
        return;
      }
      if (platform === "sub2api" && path === "/api/v1/auth/refresh") {
        // 已配置刷新令牌时账单401会触发一次续期；稳定拒绝续期，验证真实重新授权错误而非误判身份发现。
        response.writeHead(401).end(JSON.stringify({ error: "private fixture refresh diagnostic" }));
        return;
      }
      if (path !== billingPath) {
        response.writeHead(404).end();
        return;
      }
      if (unauthorized || request.headers.authorization !== "Bearer fixture-billing-access") {
        response.writeHead(401).end(JSON.stringify({ error: "private fixture diagnostic" }));
        return;
      }
      const record =
        platform === "newapi"
          ? {
              id: 1,
              request_id: "onboarding-request",
              user_id: 7,
              token_id: 3,
              type: 2,
              model_name: "fixture",
              quota: 7,
              created_at: Math.floor(Date.now() / 1000),
            }
          : {
              id: 1,
              request_id: "onboarding-request",
              user_id: 7,
              api_key_id: 3,
              model: "fixture",
              actual_cost: "0.000014",
              total_cost: "0.000014",
              created_at: new Date().toISOString(),
            };
      response.end(
        JSON.stringify({
          success: true,
          code: 0,
          data: { items: noSamples ? [] : [record], total: noSamples ? 0 : 1 },
        }),
      );
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const base = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;
    const createdProviders: string[] = [];
    let sourceID = "";
    let headers: Record<string, string> = {};
    try {
      await loginAdmin(page);
      headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
      for (const credential_name of names) {
        const response = await page.request.post(GATEWAY + "/credentials", {
          headers,
          data: {
            credential_name,
            credential_values: {
              api_base: base + "/v1",
              api_key: "fixture-inference-key",
              custom_llm_provider: "openai",
            },
          },
        });
        expect(response.status(), await response.text()).toBe(200);
        createdProviders.push(credential_name);
      }
      const providerResponse = await page.request.get(GATEWAY + "/credentials", { headers });
      expect(providerResponse.status()).toBe(200);
      const provider = (await providerResponse.json()).data.find(
        (item: { credential_name: string }) => item.credential_name === names[0],
      );
      await stableGoto(page, "/reconciliation");
      await page.getByRole("button", { name: "新增数据源", exact: true }).click();
      await page.getByLabel("名称", { exact: true }).fill("接入验收 " + suffix);
      await page.getByLabel("账单平台", { exact: true }).selectOption(platform);
      await page.getByLabel("账单后台地址", { exact: true }).fill(base);
      await page.getByLabel("平台用户 ID", { exact: true }).fill("7");
      await expect(page.getByLabel("平台用户 ID", { exact: true })).toHaveAccessibleDescription(/不是用户名或邮箱/);
      await expect(page.getByLabel("账单 Key 编号（可选）", { exact: true })).toHaveAccessibleDescription(
        new RegExp(platform === "newapi" ? "token_id" : "api_key_id"),
      );
      await expect(page.getByText("留空：核对该账号的全部 Key。", { exact: true })).toBeVisible();
      for (const name of names) await expect(page.getByRole("checkbox", { name, exact: true })).not.toBeChecked();
      await page.getByRole("checkbox", { name: names[0], exact: true }).check();
      const saved = page.waitForResponse(
        (response) => response.url().endsWith("/reconciliation/sources") && response.request().method() === "POST",
      );
      await page.getByRole("button", { name: "保存数据源", exact: true }).click();
      const savedResponse = await saved;
      expect(savedResponse.status(), await savedResponse.text()).toBe(200);
      const initial = await savedResponse.json();
      sourceID = initial.id;
      const initialScope = {
        account_id: "7",
        upstream_key_ids: [],
        supplier_ids: [provider.id],
        has_credential: false,
        usage_contract: "unknown",
      };
      expect(initial).toMatchObject(initialScope);
      await expect(page.getByRole("tab", { name: "数据源", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByText("该账号的全部 Key", { exact: true })).toBeVisible();
      const missing = page.waitForResponse((response) => response.url().endsWith(`/sources/${sourceID}/verify`));
      await page.getByRole("button", { name: "验证连接", exact: true }).click();
      const missingResponse = await missing;
      expect(missingResponse.status()).toBe(200);
      expect(await missingResponse.json()).toMatchObject({
        can_sync: false,
        limitations: expect.arrayContaining(["credential_required"]),
      });
      await expect(page.getByText("暂不可同步账单", { exact: true })).toBeVisible();
      expect(requests).toHaveLength(0);

      await page.getByRole("button", { name: "编辑", exact: true }).click();
      await page.getByLabel("账单访问凭据", { exact: true }).fill("fixture-billing-access");
      if (platform === "sub2api") {
        await page.getByText("高级设置", { exact: true }).click();
        await page.getByLabel("刷新令牌（可选）", { exact: true }).fill("fixture-refresh");
      }
      const authorization = page.waitForResponse(
        (response) => response.url().endsWith(`/sources/${sourceID}`) && response.request().method() === "PUT",
      );
      await page.getByRole("button", { name: "保存数据源", exact: true }).click();
      const authorizedResponse = await authorization;
      expect(authorizedResponse.status(), await authorizedResponse.text()).toBe(200);
      const storedAuthorization = {
        has_credential: true,
        has_refresh_token: platform === "sub2api",
        upstream_key_ids: [],
        usage_contract: "unknown",
      };
      expect(await authorizedResponse.json()).toMatchObject(storedAuthorization);
      await expect(page.getByText("暂不可同步账单", { exact: true })).toHaveCount(0);
      const verified = page.waitForResponse((response) => response.url().endsWith(`/sources/${sourceID}/verify`));
      await page.getByRole("button", { name: "验证连接", exact: true }).click();
      const verifiedResponse = await verified;
      expect(verifiedResponse.status(), await verifiedResponse.text()).toBe(200);
      const verifiedCapability = {
        can_sync: true,
        sample_count: 1,
        upstream_version: expectedVersion,
        upstream_version_source: versionPath,
      };
      expect(await verifiedResponse.json()).toMatchObject(verifiedCapability);
      await expect(page.getByText("账单接口可读取 · 1 条样本", { exact: true })).toBeVisible();
      await expect(page.getByText(expectedVersion, { exact: true })).toBeVisible();
      await expect(page.getByText(versionPath, { exact: true })).not.toBeVisible();
      await page.getByText("连接验证范围", { exact: true }).click();
      await expect(page.getByText(versionPath, { exact: true })).toBeVisible();
      await expect(page.getByText("逐尝试历史尚不完整", { exact: true })).toHaveCount(0);
      await expect(page.getByText("官方计费规则尚未验证", { exact: true })).toHaveCount(0);
      expect(requests.filter((request) => request.path === versionPath)).toEqual([
        { path: versionPath, authorization: undefined },
      ]);
      expect(
        requests
          .filter((request) => request.path === billingPath)
          .every((request) => request.authorization === "Bearer fixture-billing-access"),
      ).toBe(true);

      await page.getByRole("button", { name: "English", exact: true }).click();
      await expect(page.getByText("Billing endpoint readable · Samples: 1", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(page.getByLabel("Name", { exact: true })).toHaveValue("接入验收 " + suffix);
      await expect(page.getByLabel("Billing credential", { exact: true })).toHaveValue("");
      await expect(page.getByLabel("Billing credential", { exact: true })).toHaveAccessibleDescription(
        /Leave blank to retain authorization/,
      );
      await page.getByText("Advanced settings", { exact: true }).click();
      await expect(page.getByLabel("Usage parsing rules", { exact: true })).toHaveValue("unknown");
      if (platform === "sub2api")
        await expect(page.getByLabel("Refresh token (optional)", { exact: true })).toHaveValue("");
      await page.getByLabel("Billing key IDs (optional)", { exact: true }).fill("3");
      const edited = page.waitForResponse(
        (response) => response.url().endsWith(`/sources/${sourceID}`) && response.request().method() === "PUT",
      );
      await page.getByRole("button", { name: "Save source", exact: true }).click();
      const editedResponse = await edited;
      expect(editedResponse.status(), await editedResponse.text()).toBe(200);
      expect(await editedResponse.json()).toMatchObject({ ...storedAuthorization, upstream_key_ids: ["3"] });
      await expect(page.getByText("Billing endpoint readable · Samples: 1", { exact: true })).toHaveCount(0);
      await expect(page.getByText(expectedVersion, { exact: true })).toHaveCount(0);

      version = "";
      noSamples = true;
      await page.getByRole("button", { name: "Verify connection", exact: true }).click();
      await expect(page.getByText("Billing endpoint readable; no samples yet", { exact: true })).toBeVisible();
      await expect(page.getByText("Upstream version unavailable", { exact: true })).toBeVisible();
      version = expectedVersion;
      noSamples = false;
      await page.getByRole("button", { name: "Verify connection", exact: true }).click();
      await expect(page.getByText("Billing endpoint readable · Samples: 1", { exact: true })).toBeVisible();
      unauthorized = true;
      await page.getByRole("button", { name: "Verify connection", exact: true }).click();
      await expect(page.getByRole("alert")).toBeVisible();
      await expect(page.getByText("Billing endpoint readable · Samples: 1", { exact: true })).toHaveCount(0);
      await expect(page.getByText(expectedVersion, { exact: true })).toHaveCount(0);
      await expect(page.getByText("private fixture diagnostic", { exact: true })).toHaveCount(0);
      await expect(page.getByText("private fixture refresh diagnostic", { exact: true })).toHaveCount(0);
      expect(requests.filter((request) => request.path === "/api/v1/auth/refresh")).toHaveLength(
        platform === "sub2api" ? 1 : 0,
      );
      const allowedPaths = new Set([billingPath, versionPath]);
      if (platform === "sub2api") allowedPaths.add("/api/v1/auth/refresh");
      expect(requests.every((request) => allowedPaths.has(request.path))).toBe(true);
      expect(requests.some((request) => /\/(?:auth\/me|keys|user\/self|token)(?:\/|$)/.test(request.path))).toBe(false);
      const publicSources = await page.request.get(GATEWAY + "/reconciliation/sources", { headers });
      expect(await publicSources.text()).not.toContain("fixture-billing-access");
      expect(await publicSources.text()).not.toContain("fixture-refresh");
    } finally {
      try {
        if (sourceID)
          expect(
            (await page.request.delete(GATEWAY + "/reconciliation/sources/" + sourceID, { headers })).status(),
          ).toBe(200);
        for (const name of createdProviders)
          expect(
            (await page.request.delete(GATEWAY + "/credentials/" + encodeURIComponent(name), { headers })).status(),
          ).toBe(200);
      } finally {
        upstream.closeAllConnections();
        await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
      }
    }
  });
}
