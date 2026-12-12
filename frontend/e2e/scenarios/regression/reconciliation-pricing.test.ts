import { openCollection, openFinding } from "../../reconciliation-source";
import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 对真实Messages缓存账单执行页面导入和双语证据导出，验证参考逐桶价格和实际价差；不mock XHub接口。
 * 仅本地上游/隔离PG，finally删除来源、部署、凭据并关闭服务；同时覆盖金额差异独立分类、坏 other 和非法语义不套价、独立30m桶、双语原因和本地执行上下文。
 */
test("reconciliation exports exact cache pricing reference and snapshot differences", async ({ page }) => {
  const model = "claude-haiku-4-5-20251001";
  let upstreamCalls = 0;
  const upstream = createServer((request, response) => {
    request.resume();
    upstreamCalls++;
    response.writeHead(200, {
      "Content-Type": "application/json",
      "X-Oneapi-Request-Id": upstreamCalls === 1 ? "pricing-e2e-reference" : "unpriced-e2e-reference",
    });
    response.end(
      JSON.stringify({
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model,
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Hello." }],
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 70,
          cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 40 },
        },
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  const credential = `pricing-e2e-${Date.now()}`;
  const deploymentName = `${credential}-model`;
  const unknownDeploymentName = `${deploymentName}-unknown`;
  let source = "",
    deployment = "",
    unknownDeployment = "";
  let headers: Record<string, string> = {};
  try {
    await loginAdmin(page);
    headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
    const created = await page.request.post(GATEWAY + "/credentials", {
      headers,
      data: {
        credential_name: credential,
        credential_values: {
          api_base: `http://127.0.0.1:${port}/v1`,
          api_key: "fixture",
          custom_llm_provider: "anthropic",
        },
      },
    });
    expect(created.status(), await created.text()).toBe(200);
    const rates = [
      { side: "input", variant: "uncached", source_key: "input", usd: 0.000002 },
      { side: "output", source_key: "output", usd: 0.00001 },
      { side: "cache_read", source_key: "cache", usd: 0.0000002 },
      { side: "cache_write", source_key: "c_cache", usd: 0.0000025 },
      { side: "cache_write", variant: "1h", source_key: "c_1h_cache", usd: 0.000004 },
    ].map((rate) => ({ ...rate, measure: "token", window: "all", unit_size: 1 }));
    const saved = await page.request.post(GATEWAY + "/model/new", {
      headers,
      data: {
        model_name: deploymentName,
        litellm_params: { model, litellm_credential_name: credential, custom_llm_provider: "anthropic", rates },
        model_info: { transport: "bypass_anthropic_messages", pricing_source: "manual", endpoint_types: ["messages"] },
      },
    });
    expect(saved.status(), await saved.text()).toBe(200);
    deployment = (await saved.json()).model_info.id;
    const unknownSaved = await page.request.post(GATEWAY + "/model/new", {
      headers,
      data: {
        model_name: unknownDeploymentName,
        litellm_params: {
          model: "unknown-model",
          litellm_credential_name: credential,
          custom_llm_provider: "anthropic",
          rates: rates.map((rate) => (rate.side === "input" ? { ...rate, variant: "unsupported-fixture" } : rate)),
        },
        model_info: { transport: "bypass_anthropic_messages", pricing_source: "manual", endpoint_types: ["messages"] },
      },
    });
    expect(unknownSaved.status(), await unknownSaved.text()).toBe(200);
    unknownDeployment = (await unknownSaved.json()).model_info.id;
    const call = await page.request.post(GATEWAY + "/v1/messages", {
      headers,
      data: { model: deploymentName, max_tokens: 10, messages: [{ role: "user", content: "Verify cache reference." }] },
    });
    expect(call.status(), await call.text()).toBe(200);
    expect(Number(call.headers()["x-litellm-response-cost"])).toBeCloseTo(0.000539, 12);
    const callID = call.headers()["x-litellm-call-id"];
    await expect
      .poll(async () => (await page.request.get(GATEWAY + "/spend/logs/ui/" + callID, { headers })).status())
      .toBe(200);
    const unpricedCall = await page.request.post(GATEWAY + "/v1/messages", {
      headers,
      data: {
        model: unknownDeploymentName,
        max_tokens: 10,
        messages: [{ role: "user", content: "Verify unpriced evidence." }],
      },
    });
    expect(unpricedCall.status(), await unpricedCall.text()).toBe(200);
    // 未计价响应不发送已知费用头；账本保留零金额，后续对账必须明确该零不是免费。
    expect(unpricedCall.headers()["x-litellm-response-cost"]).toBeUndefined();
    await expect
      .poll(async () =>
        (
          await page.request.get(GATEWAY + "/spend/logs/ui/" + unpricedCall.headers()["x-litellm-call-id"], { headers })
        ).status(),
      )
      .toBe(200);
    const sourceResponse = await page.request.post(GATEWAY + "/reconciliation/sources", {
      headers,
      data: {
        name: credential,
        platform: "newapi",
        usage_contract: "newapi_04dfcbb7",
        account_id: "7",
        supplier_ids: [credential],
        timezone: "UTC",
      },
    });
    expect(sourceResponse.status(), await sourceResponse.text()).toBe(200);
    source = (await sourceResponse.json()).id;
    const profiles = await page.request.get(GATEWAY + "/reconciliation/pricing/profiles", { headers });
    expect(profiles.status()).toBe(200);
    expect(
      (await profiles.json()).data.find((profile: { id: string }) => profile.id === "haiku45").rates.cache_write_1h,
    ).toBe("2");
    const outsideCapacity = await page.request.post(GATEWAY + "/reconciliation/pricing/analyze", {
      headers,
      data: {
        platform: "newapi",
        usage_contract: "newapi_04dfcbb7",
        model,
        record: { prompt_tokens: 200000, completion_tokens: 1, other: { usage_semantic: "anthropic" } },
      },
    });
    expect(outsideCapacity.status()).toBe(200);
    expect((await outsideCapacity.json()).estimate.reasons).toContain("model_capacity_exceeded");
    for (const [tokens, expected] of [
      [272000, "0.165"],
      [272001, "0.329504"],
    ] as const) {
      const reference = await page.request.post(GATEWAY + "/reconciliation/pricing/analyze", {
        headers,
        data: {
          platform: "newapi",
          usage_contract: "newapi_04dfcbb7",
          model: "gpt-6.2-sol",
          record: { prompt_tokens: tokens, completion_tokens: 100, other: { cache_tokens: 200000 } },
        },
      });
      expect(reference.status()).toBe(200);
      expect((await reference.json()).estimate.reference_usd).toBe(expected);
    }
    // 短表按用户可见的唯一部署名定位；真实覆盖接口仍核验内部 ID 与型号/状态对应，避免点错部署。
    const coverageResponse = await page.request.get(GATEWAY + "/reconciliation/pricing/coverage", { headers });
    expect(coverageResponse.status(), await coverageResponse.text()).toBe(200);
    const coverageRows = (await coverageResponse.json()).data;
    expect(coverageRows.find((row: { id: string }) => row.id === deployment)).toMatchObject({
      name: deploymentName,
      upstream_model: model,
      status: "reference_available",
    });
    expect(coverageRows.find((row: { id: string }) => row.id === unknownDeployment)).toMatchObject({
      name: unknownDeploymentName,
      upstream_model: "unknown-model",
      status: "unknown",
    });
    await stableGoto(page, "/reconciliation");
    await page.getByRole("tab", { name: "价格依据", exact: true }).click();
    const coverageTable = page.getByRole("table", { name: "部署规则覆盖", exact: true });
    await expect(coverageTable).not.toContainText("适用条件:");
    await expect(coverageTable).not.toContainText("reconciliation.pricing.");
    const unknownCoverage = coverageTable
      .getByRole("row")
      .filter({ has: page.getByText(unknownDeploymentName, { exact: true }) });
    await expect(unknownCoverage).toContainText("未覆盖");
    await unknownCoverage.getByRole("button", { name: "查看详情", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "规则覆盖详情", exact: true })).toContainText(
      "没有匹配精确型号的官方参考",
    );
    await expect(page.getByRole("dialog")).toContainText("规则覆盖独立于模型广场价格同步");
    await page.keyboard.press("Escape");
    await expect(
      coverageTable.getByRole("row").filter({ has: page.getByText(deploymentName, { exact: true }) }),
    ).toContainText("已覆盖");
    await page.getByText("精确型号参考价卡", { exact: true }).click();
    await page.getByText("claude-opus-5-5", { exact: true }).and(page.locator("summary")).click();
    await expect(
      page
        .getByRole("link", { name: "官方依据 1", exact: true })
        .and(page.locator('a[href="https://platform.claude.com/docs/en/models/opus-5-5/overview"]')),
    ).toBeVisible();
    await page.getByLabel("数据源", { exact: true }).selectOption(source);
    await openCollection(page, "zh-CN", "file");
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    await page.getByLabel("开始日期", { exact: true }).fill(day);
    await page.getByLabel("结束日期", { exact: true }).fill(day);
    await page.getByLabel("每美元 quota 数量（历史文件换算依据）", { exact: true }).fill("1000000");
    const records = [
      {
        user_id: 7,
        token_id: 3,
        type: 2,
        request_id: "pricing-e2e-reference",
        created_at: Math.floor(now.getTime() / 1000),
        model_name: model,
        quota: 400,
        prompt_tokens: 100,
        completion_tokens: 10,
        other: {
          usage_semantic: "anthropic",
          cache_tokens: 20,
          cache_creation_tokens: 70,
          cache_creation_tokens_5m: 30,
          cache_creation_tokens_1h: 40,
        },
        credential: "must-not-export",
      },
      {
        user_id: 7,
        token_id: 3,
        type: 2,
        request_id: "unpriced-e2e-reference",
        created_at: Math.floor(now.getTime() / 1000),
        model_name: "unknown-model",
        quota: 0,
        prompt_tokens: 1,
        completion_tokens: 1,
        other: { usage_semantic: "anthropic" },
      },
      {
        user_id: 7,
        token_id: 3,
        type: 2,
        request_id: "broken-cache-evidence",
        created_at: Math.floor(now.getTime() / 1000),
        model_name: "gpt-6.2-sol",
        quota: 0,
        prompt_tokens: 110,
        completion_tokens: 0,
        other: '{"credential":"must-not-export-broken"',
      },
      {
        user_id: 7,
        token_id: 3,
        type: 2,
        request_id: "bad-usage-semantic",
        created_at: Math.floor(now.getTime() / 1000),
        model_name: "gpt-6.2-sol",
        quota: 100000,
        prompt_tokens: 110,
        completion_tokens: 0,
        other: { usage_semantic: { private: "must-not-export-semantic" } },
      },
      {
        user_id: 7,
        token_id: 3,
        type: 2,
        request_id: "explicit-30m-evidence",
        created_at: Math.floor(now.getTime() / 1000),
        model_name: "gpt-6.2-sol",
        quota: 270,
        prompt_tokens: 110,
        completion_tokens: 0,
        other: { cache_creation_tokens: 100, cache_creation_tokens_30m: 100 },
      },
      {
        user_id: 7,
        token_id: 3,
        type: 2,
        request_id: "audio-evidence",
        created_at: Math.floor(now.getTime() / 1000),
        model_name: "gpt-6.2-sol",
        quota: 0,
        prompt_tokens: 110,
        completion_tokens: 0,
        other: { audio_tokens: 1 },
      },
    ];
    await page.getByLabel("选择账单文件", { exact: true }).setInputFiles({
      name: "pricing.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(records)),
    });
    const response = page.waitForResponse(
      (r) => r.url().endsWith(`/sources/${source}/runs`) && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: "确认导入并核对", exact: true }).click();
    const runResponse = await response;
    expect(runResponse.status(), await runResponse.text()).toBe(200);
    const run = await runResponse.json();
    expect(run.matched_count).toBe(2);
    const analysis = run.findings.find(
      (finding: { request_id: string }) => finding.request_id === "pricing-e2e-reference",
    ).pricing_analysis;
    expect(analysis.normalization.usage.total_input).toBe(190);
    expect(analysis.estimate.reference_usd).toBe("0.0002695");
    expect(analysis.estimate.status).toBe("reference_only");
    expect(analysis.xhub_snapshot.recomputed_usd).toBe("0.000539");
    expect(analysis.xhub_snapshot.rate_differences).toHaveLength(5);
    const localClockEvidence = run.findings.find(
      (finding: { request_id: string }) => finding.request_id === "pricing-e2e-reference",
    ).xhub_record;
    // 现代账单提供实际计价冻结时刻，早于或等于发送边界；试算不能只取稍后的尝试时间。
    expect(Number.isFinite(Date.parse(localClockEvidence.price_source.frozen_at))).toBe(true);
    expect(Date.parse(localClockEvidence.price_source.frozen_at)).toBeLessThanOrEqual(
      Date.parse(localClockEvidence.timestamp),
    );
    const brokenAnalysis = run.findings.find(
      (finding: { request_id: string }) => finding.request_id === "broken-cache-evidence",
    ).pricing_analysis;
    expect(brokenAnalysis.normalization.status).toBe("unknown");
    const malformed = run.findings.find(
      (finding: { request_id: string }) => finding.request_id === "bad-usage-semantic",
    ).pricing_analysis;
    expect(malformed.normalization.status).toBe("unknown");
    expect(malformed.estimate.reference_usd).toBeUndefined();
    expect(malformed.observed_usd).toBe("0.1");
    expect(brokenAnalysis.estimate.reference_usd).toBeUndefined();
    expect(
      run.findings.find((finding: { request_id: string }) => finding.request_id === "explicit-30m-evidence")
        .pricing_analysis.estimate.reference_usd,
    ).toBe("0.00027");
    await expect(page.getByText("供应商记录 6 条，已关联 2 条。")).toBeVisible();
    await page.getByLabel("金额状态", { exact: true }).selectOption("differences");
    await expect(page.getByLabel("差异原因", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("table", { name: /^(Comparison records|对账记录)$/ })).toContainText(
      "pricing-e2e-reference",
    );
    await expect(page.getByRole("table", { name: /^(Comparison records|对账记录)$/ })).toContainText("金额不一致");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(page.getByLabel("Amount status", { exact: true })).toHaveValue("differences");
    await expect(page.getByRole("table", { name: /^(Comparison records|对账记录)$/ })).toContainText("Amounts differ");
    await page.getByRole("button", { name: "中文", exact: true }).click();
    const matchedRow = await openFinding(page, "pricing-e2e-reference", "zh-CN", true);
    await expect(matchedRow.getByText("三项守恒差额", { exact: true })).toBeVisible();
    await expect(matchedRow.getByRole("table", { name: "参考费用分项", exact: true })).toContainText(
      "缓存写入（1 小时）",
    );
    await expect(matchedRow.getByText("-0.0002695 USD", { exact: true })).toBeVisible();
    const unknownRow = await openFinding(page, "unpriced-e2e-reference", "zh-CN", true);
    await expect(unknownRow.getByText("没有匹配精确型号的官方参考", { exact: true })).toBeVisible();
    await expect(
      unknownRow.getByText("XHub 未完成此请求计价；入账金额为零不代表免费使用", { exact: true }),
    ).toBeVisible();
    const brokenRow = await openFinding(page, "broken-cache-evidence", "zh-CN", true);
    await expect(
      brokenRow.getByText("NewAPI 缓存证据（other）缺失或损坏，请获取完整日志", { exact: true }).first(),
    ).toBeVisible();
    const malformedRow = await openFinding(page, "bad-usage-semantic", "zh-CN", true);
    await expect(malformedRow.getByText("用量语义或版本契约未知", { exact: true }).first()).toBeVisible();
    const shortTTLRow = await openFinding(page, "explicit-30m-evidence", "zh-CN", true);
    await expect(shortTTLRow.getByRole("table", { name: "参考费用分项", exact: true })).toContainText(
      "缓存写入（30 分钟）",
    );
    const audioRow = await openFinding(page, "audio-evidence", "zh-CN", true);
    await expect(audioRow.getByText("存在未支持的独立多模态计费量", { exact: true }).first()).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(page.getByText("6 supplier records; 2 linked.")).toBeVisible();
    for (const [id, message] of [
      ["unpriced-e2e-reference", "XHub did not price this request; a zero recorded amount does not mean free usage"],
      ["audio-evidence", "Unsupported independent multimodal usage is present"],
      ["bad-usage-semantic", "Usage semantics or version contract is unknown"],
      ["broken-cache-evidence", "NewAPI cache evidence (other) is missing or invalid; obtain the complete log"],
    ]) {
      const drawer = await openFinding(page, id, "en", true);
      await expect(drawer.getByText(message, { exact: true }).first()).toBeVisible();
    }
    const englishTTL = await openFinding(page, "explicit-30m-evidence", "en", true);
    await expect(englishTTL.getByRole("table", { name: "Reference cost components", exact: true })).toContainText(
      "Cache write (30 minutes)",
    );
    const englishMatch = await openFinding(page, "pricing-e2e-reference", "en", true);
    await expect(englishMatch.getByText("Three-part conserving difference", { exact: true })).toBeVisible();
    await expect(englishMatch.getByRole("table", { name: "Reference cost components", exact: true })).toContainText(
      "Cache write (1 hour)",
    );
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: "Pricing reference", exact: true }).click();
    const englishCoverage = page.getByRole("table", { name: "Deployment rule coverage", exact: true });
    await expect(englishCoverage).not.toContainText("Required conditions:");
    await expect(englishCoverage).not.toContainText("reconciliation.pricing.");
    const englishUnknown = englishCoverage
      .getByRole("row")
      .filter({ has: page.getByText(unknownDeploymentName, { exact: true }) });
    await expect(englishUnknown).toContainText("Not covered");
    await englishUnknown.getByRole("button", { name: "View details", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Rule coverage details", exact: true })).toContainText(
      "No official reference for the exact model identity",
    );
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: "Results", exact: true }).click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export evidence", exact: true }).click();
    const stream = await (await download).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    const exported = Buffer.concat(chunks).toString();
    const invalidEvidence = JSON.parse(exported).findings.find(
      (finding: { request_id: string }) => finding.request_id === "bad-usage-semantic",
    );
    expect(invalidEvidence.supplier_record.other.usage_semantic).toBeNull();
    expect(invalidEvidence.pricing_analysis.estimate.reference_usd).toBeUndefined();
    expect(exported).not.toContain("must-not-export");
    expect(
      JSON.parse(exported).findings.find(
        (finding: { request_id: string }) => finding.request_id === "unpriced-e2e-reference",
      ).pricing_analysis.xhub_snapshot.xhub_amount_usd,
    ).toBe("0");
    expect(
      JSON.parse(exported).findings.find((finding: { request_id: string }) => finding.request_id === "audio-evidence")
        .supplier_record.other.audio_tokens,
    ).toBe("1");
    expect(
      JSON.parse(exported).findings.find(
        (finding: { request_id: string }) => finding.request_id === "pricing-e2e-reference",
      ).pricing_analysis.xhub_snapshot.difference_components,
    ).toHaveLength(3);
    // 供应商独有priority等级只能阻断供应商参考，不能污染同一笔XHub既有账单的本地快照试算。
    const independent = await page.request.post(GATEWAY + `/reconciliation/sources/${source}/runs`, {
      headers,
      data: { from: day, to: day, quota_per_unit: "1000000", records: [{ ...records[0], service_tier: "priority" }] },
    });
    expect(independent.status(), await independent.text()).toBe(200);
    const independentAnalysis = (await independent.json()).findings[0].pricing_analysis;
    expect(independentAnalysis.estimate.status).toBe("unknown");
    expect(independentAnalysis.xhub_snapshot.estimate.reference_usd).toBe("0.0002695");
  } finally {
    if (source)
      expect((await page.request.delete(GATEWAY + "/reconciliation/sources/" + source, { headers })).status()).toBe(
        200,
      );
    if (unknownDeployment)
      expect(
        (await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: unknownDeployment } })).status(),
      ).toBe(200);
    if (deployment)
      expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: deployment } })).status()).toBe(
        200,
      );
    expect(
      (await page.request.delete(GATEWAY + "/credentials/" + encodeURIComponent(credential), { headers })).status(),
    ).toBe(200);
    upstream.closeAllConnections();
    await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
  }
});
