import { expect, test } from "@playwright/test";
import { GATEWAY, UPSTREAM, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 真实浏览器在同一行核对统一价和同价显式缓存的三档候选，再通过隔离网关调用验证来源 -1 分档的实际账单及双语展示。
 * 使用独立数据库和本地供应商；finally 删除部署，测试运行器清理专属 schema 和进程。 */
test("market tier confirmation controls actual billing", async ({ page }) => {
  await loginAdmin(page);
  const headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
  expect((await page.request.post(GATEWAY + "/reload/model_cost_map", { headers })).status()).toBe(200);
  const created = await page.request.post(GATEWAY + "/model/new", {
    headers,
    data: {
      model_name: "e2e-tier-deployment",
      litellm_params: {
        model: "e2e-tier-upstream",
        custom_llm_provider: "custom",
        api_base: UPSTREAM,
        api_key: "sk-fake",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000001,
      },
      model_info: {
        transport: "bypass_openai_chat",
        endpoint_types: ["chat"],
        pricing_source: "manual",
        base_model: "e2e-market-tier",
      },
    },
  });
  expect(created.status(), await created.text()).toBe(200);
  const id = (await created.json()).model_info.id;
  let sequence = 0;
  const cost = async () => {
    const response = await page.request.post(GATEWAY + "/v1/chat/completions", {
      headers,
      data: {
        model: "e2e-tier-deployment",
        messages: [{ role: "user", content: `Verify tier billing ${++sequence}.` }],
      },
    });
    expect(response.status(), await response.text()).toBe(200);
    return Number(response.headers()["x-litellm-response-cost"]);
  };
  try {
    const before = await cost();
    expect(before).toBeGreaterThan(0);
    await stableGoto(page, "/price-data");
    // 管理员目录的筛选与本地档案也使用统一控件，真实数据从价格同步接口加载。
    await page.getByRole("combobox", { name: "模型排序", exact: true }).click();
    await page.getByRole("option", { name: "输入价格", exact: true }).click();
    await page.getByRole("combobox", { name: "上下文长度", exact: true }).click();
    await page.getByRole("option", { name: "不限", exact: true }).click();
    await page.getByRole("tab", { name: "本地模型列表", exact: true }).click();
    await page.getByRole("combobox", { name: "本地模型状态", exact: true }).click();
    await page.getByRole("option", { name: "已下架", exact: true }).click();
    await page.getByRole("combobox", { name: "本地模型状态", exact: true }).click();
    await page.getByRole("option", { name: "全部", exact: true }).click();
    await page.getByRole("textbox", { name: "搜索本地模型", exact: true }).fill("e2e-market-tier");
    await expect(page.getByRole("row").filter({ hasText: "e2e-market-tier" })).toHaveCount(1);
    await page.getByRole("tab", { name: "部署价格更新", exact: true }).click();
    const section = page.getByRole("region", { name: "部署价格更新", exact: true });
    const row = section.getByRole("row").filter({ hasText: "e2e-tier-deployment" });
    await expect(row).toContainText("输入 Token：0 < 数量 ≤ 5");
    await expect(row).toContainText("输入 Token：5 < 数量 ≤ 64,000");
    await expect(row).toContainText("输入 Token：64,000 < 数量 ≤ 128,000");
    // 全选必须能选中真实待更新项目，取消全选不会调价；随后仅确认本例部署。
    const selectAll = section.getByRole("checkbox", { name: "选择全部可更新部署" });
    await selectAll.check();
    await expect(selectAll).toBeChecked();
    await expect(section.getByRole("button", { name: /核对已选价格（[1-9]/ })).toBeEnabled();
    await selectAll.uncheck();
    await expect(section.getByRole("button", { name: "核对已选价格（0）" })).toBeDisabled();
    await row.getByRole("checkbox", { name: "选择 e2e-tier-deployment", exact: true }).check();
    await section.getByRole("button", { name: "核对已选价格（1）" }).click();
    const dialog = page.getByRole("dialog", { name: "确认更新 1 个部署" });
    const comparison = dialog.getByRole("table", { name: "e2e-tier-deployment 价格对比" });
    const inputRow = comparison.getByRole("row", { name: /^输入/ });
    await expect(inputRow).toHaveCount(1);
    const cells = inputRow.getByRole("cell");
    await expect(cells.nth(0)).toContainText("统一价");
    await expect(cells.nth(0)).toContainText("$1");
    await expect(cells.nth(1)).toContainText("输入 Token：5 < 数量 ≤ 64,000");
    await expect(cells.nth(1).getByRole("listitem")).toHaveCount(3);
    await expect(inputRow.getByRole("rowheader")).toContainText("改为分档");
    await expect(dialog.getByRole("button", { name: "确认更新价格" })).toBeInViewport();
    await test.info().attach("tiered-price-comparison", {
      body: await dialog.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    expect(await cost()).toBeCloseTo(before, 10);
    await row.getByRole("button", { name: "核对并更新" }).click();
    await dialog.getByRole("button", { name: "确认更新价格" }).click();
    await expect(section.getByRole("status")).toHaveText("已更新 1 个部署的价格。");
    expect(await cost()).toBeCloseTo(0.000022, 10);
    await expect(row).toHaveCount(0);
    const preview = await page.request.get(GATEWAY + "/price/deployments", { headers });
    expect(preview.status()).toBe(200);
    const saved = (await preview.json()).deployments.find((item: { id: string }) => item.id === id);
    expect(saved.changed).toBe(false);
    expect(saved.reason).toBe("");
    expect(saved.proposed_tiers).toHaveLength(3);
    for (const tier of saved.proposed_tiers) {
      expect(tier.rates.filter((rate: { side: string }) => rate.side === "cache_read")).toHaveLength(1);
    }
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("tab", { name: "Deployment price updates", exact: true }).click();
    const englishSection = page.getByRole("region", { name: "Deployment price updates", exact: true });
    await expect(englishSection.getByRole("row").filter({ hasText: "e2e-tier-deployment" })).toHaveCount(0);
    await englishSection.getByRole("button", { name: /^All deployments/ }).click();
    const updatedRow = englishSection.getByRole("row").filter({ hasText: "e2e-tier-deployment" });
    await expect(updatedRow.getByRole("checkbox", { name: "Select e2e-tier-deployment", exact: true })).toBeDisabled();
    await expect(updatedRow).toContainText("Prices match");
    await expect(updatedRow).toContainText(
      "Input tokens: 0 < amount ≤ 5",
    );
    // 真实授权卡片必须显示当前已确认档位，不再将分档部署标为缺价；语言切换不影响账单。
    await stableGoto(page, "/mine-models");
    await page.getByRole("textbox", { name: "Search", exact: true }).fill("e2e-tier-deployment");
    const card = page.getByRole("article").filter({ hasText: "e2e-tier-deployment" });
    await expect(card).toContainText("$1–$3");
    await expect(card).toContainText("$2–$4");
    await expect(card).not.toContainText("Price unavailable");
    await card.getByRole("button", { name: "Model details", exact: true }).click();
    const detail = page.getByRole("dialog");
    await expect(detail.getByRole("table", { name: "Input tokens: 0 < amount ≤ 5", exact: true })).toBeVisible();
    await expect(
      detail.getByRole("table", { name: "Input tokens: 5 < amount ≤ 64,000", exact: true }),
    ).toBeVisible();
    await expect(detail.getByRole("table", { name: "Input tokens: 64,000 < amount ≤ 128,000", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await card.getByRole("button", { name: "模型详情", exact: true }).click();
    await expect(detail.getByRole("table", { name: "输入 Token：5 < 数量 ≤ 64,000", exact: true })).toBeVisible();
    expect(await cost()).toBeCloseTo(0.000022, 10);
  } finally {
    expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status()).toBe(200);
  }
});
