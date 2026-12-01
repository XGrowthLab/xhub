import { expect, test } from "@playwright/test";
import { GATEWAY, UPSTREAM, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 浏览器按部署授权自动跟价，来源同步后用真实网关请求核对账单、隔离人工部署、审计和官方冲突。
 * 使用 E2E_MARKET_PRICE_POLICY=1 本地目录；覆盖中英切换、撤销和过期确认，finally 恢复来源并删除所有测试部署。
 */
test("per-deployment Modelink policy updates actual bills with evidence", async ({ page }) => {
  await loginAdmin(page);
  const headers = { Authorization: "Bearer " + await sessionBearer(page) };
  const ids: string[] = [];
  /** 切换本地报价并调用真实同步接口；不操作公共供应商，状态由 finally 恢复。 */
  const sync = async (enabled: boolean) => {
    expect((await page.request.post(UPSTREAM + "/e2e/market-variant", { data: { enabled } })).status()).toBe(200);
    const response = await page.request.post(GATEWAY + "/reload/model_cost_map", { headers });
    expect(response.status(), await response.text()).toBe(200);
  };
  let sequence = 0;
  /** 通过部署名称产生新计量请求并读取计费响应头，英文提示词和原始内容不会被界面语言修改。 */
  const cost = async (model: string) => {
    const response = await page.request.post(GATEWAY + "/v1/chat/completions", { headers, data: {
      model, messages: [{ role: "user", content: `Check policy billing ${++sequence}.` }],
    } });
    expect(response.status(), await response.text()).toBe(200);
    return Number(response.headers()["x-litellm-response-cost"]);
  };
  /** 读取准确部署的版本，供本地官方差异复核；必须通过真实管理接口获得当前预览。 */
  const preview = async () => {
    const response = await page.request.get(GATEWAY + "/price/deployments", { headers });
    expect(response.status()).toBe(200);
    return (await response.json()).deployments.find((row: { id: string }) => row.id === ids[0]);
  };
  try {
    await sync(false);
    for (const name of ["e2e-policy-auto", "e2e-policy-manual"]) {
      const response = await page.request.post(GATEWAY + "/model/new", { headers, data: {
        model_name: name, litellm_params: { model: name, api_base: UPSTREAM, api_key: "sk-fake", custom_llm_provider: "custom" },
        model_info: { base_model: "e2e-policy-base", transport: "bypass_openai_chat", endpoint_types: ["chat"] },
      } });
      expect(response.status(), await response.text()).toBe(200); ids.push((await response.json()).model_info.id);
    }
    const before = await cost("e2e-policy-auto"); expect(before).toBeGreaterThan(0);
    expect(await cost("e2e-policy-manual")).toBeCloseTo(before, 10);
    await stableGoto(page, "/price-data"); await page.getByRole("tab", { name: "部署价格更新", exact: true }).click();
    const section = page.getByRole("region", { name: "部署价格更新", exact: true });
    await section.getByRole("button", { name: /^全部部署/ }).click();
    const row = section.getByRole("row").filter({ hasText: "e2e-policy-auto" });
    await expect(row).toContainText("人工确认"); await expect(row).toContainText("尚未独立核验官网价格");
    await row.getByRole("button", { name: "启用自动跟价" }).click();
    const policyDialog = page.getByRole("dialog", { name: "e2e-policy-auto 的计价策略" });
    await policyDialog.getByRole("button", { name: "取消", exact: true }).click();
    expect((await preview()).policy.mode).toBe("manual");
    await row.getByRole("button", { name: "启用自动跟价" }).click();
    await policyDialog.getByRole("button", { name: "确认计价策略" }).click();
    await expect(row).toContainText("自动跟随 Modelink");
    await sync(true); await section.getByRole("button", { name: "刷新对比" }).click();
    await expect(row).toContainText("价格已一致");
    expect(await cost("e2e-policy-auto")).toBeCloseTo(before * 2, 10);
    expect(await cost("e2e-policy-manual")).toBeCloseTo(before, 10);
    await row.getByRole("button", { name: "调价记录" }).click();
    const history = page.getByRole("dialog", { name: "e2e-policy-auto 的调价记录" });
    await expect(history).toContainText("已采用 Modelink 价格");
    await expect(history.getByRole("columnheader", { name: "调整前价格" })).toBeVisible();
    await expect(history.getByRole("columnheader", { name: "调整后价格" })).toBeVisible();
    await expect(history).toContainText("$6"); await page.keyboard.press("Escape");
    // 本地证据接口是管理员核验记录，绝不以 Modelink 自称官方替代独立核验。
    for (const status of ["conflict", "cleared"]) {
      const current = await preview();
      const reference = await page.request.post(GATEWAY + "/price/deployments/reference", { headers, data: {
        id: current.id, version: current.version, reference_version: current.official_reference.revision, status, source_url: "https://provider.example/pricing", note: "Synthetic reference review",
      } }); expect(reference.status(), await reference.text()).toBe(200);
      if (status === "conflict") {
        // 已保存的新冲突不能被另一旧窗口解除；真实接口拒绝后，刷新页面仍展示原阻断且费用保持不变。
        const stale = await page.request.post(GATEWAY + "/price/deployments/reference", { headers, data: {
          id: current.id, version: current.version, reference_version: current.official_reference.revision,
          status: "cleared", source_url: "https://provider.example/pricing", note: "Stale review must not clear a newer conflict",
        } }); expect(stale.status(), await stale.text()).toBe(409);
      }
      await sync(false); await section.getByRole("button", { name: "刷新对比" }).click();
      if (status === "conflict") { await expect(row).toContainText("存在官网参考冲突"); expect(await cost("e2e-policy-auto")).toBeCloseTo(before * 2, 10); }
      else { await expect(row).toContainText("尚未独立核验官网价格"); expect(await cost("e2e-policy-auto")).toBeCloseTo(before, 10); }
    }
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("tab", { name: "Deployment price updates", exact: true }).click();
    const english = page.getByRole("region", { name: "Deployment price updates", exact: true });
    await english.getByRole("button", { name: /^All deployments/ }).click();
    const updatedRow = english.getByRole("row").filter({ hasText: "e2e-policy-auto" });
    await updatedRow.getByRole("button", { name: "Use manual confirmation" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm pricing policy" }).click();
    await expect(updatedRow).toContainText("Manual confirmation");
    await sync(true); expect(await cost("e2e-policy-auto")).toBeCloseTo(before, 10);
    // 确认框打开后来源再次变化，旧预览必须返回可见失败，不可静默授权。
    await updatedRow.getByRole("button", { name: "Enable automatic pricing" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm pricing policy" }).click();
    await expect(page.getByRole("alert")).toContainText("Policy was not saved");
    expect((await preview()).policy.mode).toBe("manual");
  } finally {
    for (const id of ids) expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status()).toBe(200);
    await sync(false);
  }
});
