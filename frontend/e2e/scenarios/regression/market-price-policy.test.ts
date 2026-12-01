import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { GATEWAY, UPSTREAM, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 真实浏览器核对官网快照与 Modelink 五维价，显式开启自动后实际账单降到参考价。
 * 冲突保持跨同步、重核不改价、人工确认允许差价；中英切换和旧窗口失败均可见，finally 删除部署并恢复本地来源。
 * E2E_MARKET_PRICE_POLICY=1 的测试二进制冻结参考核验日期，生产没有时钟环境入口。
 */
test("per-deployment Modelink policy updates actual bills with evidence", async ({ page }) => {
  await loginAdmin(page);
  const headers = { Authorization: "Bearer " + await sessionBearer(page) };
  const ids: string[] = [];
  const control=JSON.parse(readFileSync(join(process.env.E2E_RUN_DIR!,"enterprise-fixture.json"),"utf8")).control;
  /** 仅切换测试二进制的资料核验时钟，生产无该入口；finally恢复，账单与认证时钟不变。 */
  const referenceClock=async(state:"fresh"|"expired")=>{expect((await page.request.post(control+"/pricing-reference/clock",{data:{state}})).status()).toBe(200);};
  /** 只切换本地合成来源，真实执行同步事务；结束时恢复来源，不访问供应商。 */
  const sync = async (enabled: boolean) => {
    expect((await page.request.post(UPSTREAM + "/e2e/market-variant", { data: { enabled } })).status()).toBe(200);
    const response = await page.request.post(GATEWAY + "/reload/model_cost_map", { headers });
    expect(response.status(), await response.text()).toBe(200);
  };
  let sequence = 0;
  /** 产生独立真实网关计量请求，返回数据库配置计算的账单金额；提示词保持英文。 */
  const cost = async (model: string) => {
    const response = await page.request.post(GATEWAY + "/v1/chat/completions", { headers, data: {
      model, messages: [{ role: "user", content: `Check policy billing ${++sequence}.` }],
    } });
    expect(response.status(), await response.text()).toBe(200);
    expect(response.headers()["x-litellm-response-cost"],JSON.stringify({headers:response.headers(),body:await response.json(),preview:await preview()})).toBeDefined();return Number(response.headers()["x-litellm-response-cost"]);
  };
  /** 精确 ID 查询持久化预览；用户动作均带后台当前版本，禁止猜测版本号。 */
  const preview = async (id=ids[0]) => {
    const response = await page.request.get(GATEWAY + "/price/deployments", { headers });expect(response.status()).toBe(200);
    return (await response.json()).deployments.find((row: { id: string }) => row.id === id);
  };
  try {
    await sync(false);
    const rates=[{side:"input",variant:"uncached",source_key:"ncache",usd:.000002},{side:"output",source_key:"output",usd:.00001},{side:"cache_read",source_key:"cache",usd:.0000002},{side:"cache_write",source_key:"c_cache",usd:.0000025},{side:"cache_write",variant:"1h",source_key:"c_1h_cache",usd:.000004}].map(rate=>({...rate,measure:"token",window:"all",unit_size:1}));
    for (const name of ["e2e-policy-auto", "e2e-policy-manual","e2e-policy-unknown"]) {
      const response = await page.request.post(GATEWAY + "/model/new", { headers, data: {
        model_name: name, litellm_params: { model: name.endsWith("unknown")?"unknown-model":"claude-haiku-4-5-20251001", api_base: UPSTREAM, api_key: "sk-fake", custom_llm_provider: "openai",rates },
        model_info: { base_model: "e2e-policy-base",pricing_source:"manual", transport: "bypass_openai_chat", endpoint_types: ["chat"] },
      } });expect(response.status(), await response.text()).toBe(200); ids.push((await response.json()).model_info.id);
    }
    const before = await cost("e2e-policy-auto"); expect(before).toBeGreaterThan(0);expect(await cost("e2e-policy-manual")).toBeCloseTo(before, 10);
    await stableGoto(page, "/price-data"); await page.getByRole("tab", { name: "部署价格更新", exact: true }).click();
    const section = page.getByRole("region", { name: "部署价格更新", exact: true });await section.getByRole("button", { name: /^全部部署/ }).click();
    const row = section.getByRole("row").filter({ hasText: "e2e-policy-auto" });const unknown=section.getByRole("row").filter({hasText:"e2e-policy-unknown"});
    await expect(row).toContainText("人工确认");await expect(row).toContainText("Modelink 与官网参考：与已核验快照一致");await expect(unknown).toContainText("Modelink 与官网参考：依据不足");
    await row.getByText("官网参考与逐项差价",{exact:true}).click();await expect(row).toContainText("核验有效期至：2026-12-08T00:00:00Z");await expect(row.getByRole("link",{name:"官网来源 1"})).toHaveAttribute("href",/^https:\/\//);
    await row.getByRole("button", { name: "启用自动跟价" }).click();
    const policyDialog = page.getByRole("dialog", { name: "e2e-policy-auto 的计价策略" });await policyDialog.getByRole("button", { name: "取消", exact: true }).click();expect((await preview()).policy.mode).toBe("manual");
    await row.getByRole("button", { name: "启用自动跟价" }).click();await policyDialog.getByRole("button", { name: "确认计价策略" }).click();await expect(row).toContainText("自动跟随 Modelink");
    await sync(false);await section.getByRole("button",{name:"刷新对比"}).click();await expect(row).toContainText("价格已一致");expect(await cost("e2e-policy-auto")).toBeCloseTo(before/2,10);expect(await cost("e2e-policy-manual")).toBeCloseTo(before,10);
    await row.getByRole("button",{name:"调价记录"}).click();const history=page.getByRole("dialog",{name:"e2e-policy-auto 的调价记录"});await expect(history).toContainText("已采用 Modelink 价格");await expect(history.getByRole("columnheader",{name:"调整前价格"})).toBeVisible();await expect(history.getByRole("columnheader",{name:"调整后价格"})).toBeVisible();await page.keyboard.press("Escape");
    await sync(true);await section.getByRole("button",{name:"刷新对比"}).click();await expect(row).toContainText("Modelink 与官网参考：发现价格差异");await expect(row).toContainText("官网参考存在冲突，保留当前价格");expect(await cost("e2e-policy-auto")).toBeCloseTo(before/2,10);
    await sync(false);await section.getByRole("button",{name:"刷新对比"}).click();await expect(row).toContainText("已记录的冲突会暂停自动跟价");await row.getByRole("button",{name:"重新核验官网参考"}).click();await expect(row.getByText(/已记录的冲突/)).toHaveCount(0);await expect(row.getByRole("status")).toContainText("参考核验完成：与已核验快照一致");expect((await preview()).official_reference.status).toBe("verified");
    // 人工锁定具有独立修订；旧窗口不得解除更新后的冲突，取消/失败不丢用户理由。
    const mark=async (note:string)=>{const value=await preview();const response=await page.request.post(GATEWAY+"/price/deployments/reference",{headers,data:{id:value.id,version:value.version,reference_version:value.official_reference.revision,status:"conflict",source_url:"https://platform.claude.com/docs/en/about-claude/pricing",note}});expect(response.status(),await response.text()).toBe(200);};
    await mark("Fixture review A");await section.getByRole("button",{name:"刷新对比"}).click();await row.getByRole("button",{name:"解除人工冲突"}).click();const resolve=page.getByRole("dialog",{name:"解除 e2e-policy-auto 的人工冲突"});await resolve.getByRole("textbox",{name:"解除理由"}).fill("Reviewed source and supplier quote");await mark("Fixture review B");await resolve.getByRole("button",{name:"确认解除"}).click();await expect(resolve.getByRole("alert")).toContainText("理由已保留");await expect(resolve.getByRole("textbox")).toHaveValue("Reviewed source and supplier quote");await resolve.getByRole("button",{name:"取消",exact:true}).click();
    await section.getByRole("button",{name:"刷新对比"}).click();await row.getByRole("button",{name:"解除人工冲突"}).click();await resolve.getByRole("textbox",{name:"解除理由"}).fill("Reviewed latest source evidence");await resolve.getByRole("button",{name:"确认解除"}).click();await expect(row).toContainText("官网参考仍未核验");expect((await preview()).official_reference.status).toBe("unverified");await sync(false);expect((await preview()).official_reference.status).toBe("unverified");await section.getByRole("button",{name:"刷新对比"}).click();await row.getByRole("button",{name:"重新核验官网参考"}).click();await expect(row.getByText(/官网参考仍未核验/)).toHaveCount(0);expect((await preview()).official_reference.status).toBe("verified");
    // 缺乏精确型号证据的部署仍可显式采用 Modelink 报价，提示清楚，不能出现按钮无反应。
    await unknown.getByRole("button",{name:"核对并更新",exact:true}).click();const manual=page.getByRole("dialog");await expect(manual).toContainText("尚未确认与有效官网参考一致");await manual.getByRole("button",{name:"确认更新价格",exact:true}).click();await expect(manual).toHaveCount(0);expect((await preview(ids[2])).changed).toBe(false);
    await page.getByRole("button", { name: "English", exact: true }).click();await page.getByRole("tab", { name: "Deployment price updates", exact: true }).click();
    const english=page.getByRole("region",{name:"Deployment price updates",exact:true});await english.getByRole("button",{name:/^All deployments/}).click();const updatedRow=english.getByRole("row").filter({hasText:"e2e-policy-auto"});await expect(updatedRow).toContainText("Modelink vs official reference: Matches the reviewed snapshot");
    await updatedRow.getByRole("button",{name:"Use manual confirmation"}).click();await page.getByRole("dialog").getByRole("button",{name:"Confirm pricing policy"}).click();await expect(updatedRow).toContainText("Manual confirmation");
    await sync(true);expect(await cost("e2e-policy-auto")).toBeCloseTo(before/2,10);
    // 来源已变化而页面未刷新，旧版本确认必须显式失败，不得静默授权。
    await updatedRow.getByRole("button",{name:"Enable automatic pricing"}).click();await page.getByRole("dialog").getByRole("button",{name:"Confirm pricing policy"}).click();await expect(page.getByRole("alert")).toContainText("Policy was not saved");expect((await preview()).policy.mode).toBe("manual");
    // 资料过期不能靠同一快照反复重核恢复，页面必须给出真实升级步骤与人工处理边界。
    await page.getByRole("dialog").getByRole("button",{name:"Cancel",exact:true}).click();await referenceClock("expired");await english.getByRole("button",{name:"Refresh comparison"}).click();await expect(updatedRow).toContainText("Reference snapshot expired");await expect(updatedRow).toContainText("has no separate reference import or online update");await updatedRow.getByRole("button",{name:"Recheck official reference"}).click();await expect(updatedRow.getByRole("status")).toContainText("Reference check completed: Reference snapshot expired");let expired=await preview();expect(expired.official_reference.status).toBe("expired");expect(expired.proposed_official_comparison.reference.checked_at).toBe("2026-12-01");expect(await cost("e2e-policy-auto")).toBeCloseTo(before/2,10);
    await page.getByRole("button",{name:"中文",exact:true}).click();await page.getByRole("tab",{name:"部署价格更新",exact:true}).click();await section.getByRole("button",{name:/^全部部署/}).click();await expect(row).toContainText("暂不支持单独导入或在线更新");await row.getByRole("button",{name:"重新核验官网参考"}).click();await expect(row.getByRole("status")).toContainText("参考核验完成：参考快照已过期");await row.getByRole("button",{name:"核对并更新",exact:true}).click();await expect(page.getByRole("dialog")).toContainText("尚未确认与有效官网参考一致");await page.getByRole("dialog").getByRole("button",{name:"确认更新价格",exact:true}).click();await expect(page.getByRole("dialog")).toHaveCount(0);expect(await cost("e2e-policy-auto")).toBeCloseTo(before,10);expired=await preview();expect(expired.proposed_official_comparison.status).toBe("expired");expect(expired.proposed_official_comparison.reference.checked_at).toBe("2026-12-01");
  } finally {
    await referenceClock("fresh");
    for (const id of ids) expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status()).toBe(200);
    await sync(false);
  }
});
