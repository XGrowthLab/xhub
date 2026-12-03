import { expect, test } from "@playwright/test";
import {
  closeReconciliationDialog,
  createSource,
  openCollection,
  openFinding,
  openHistory,
} from "../../reconciliation-source";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 验证平台独立入口、多供应商范围、真实推理账单、缺账与缺范围证据区分、双语结果、人工处理和导出。
 * 上游只固定模型响应，不 mock XHub API；所有来源/部署/凭据在 finally 删除，批次随隔离 schema 清理。 */
test("platform reconciliation links real bills and keeps suppliers isolated", async ({ page }) => {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const suffix = String(Date.now());
  const upstream = createServer((request, response) => {
    request.resume();
    response.writeHead(200, {
      "Content-Type": "application/json",
      "X-Oneapi-Request-Id": "supplier-request-20261201-18164533191410008268d9d6BjK9swhB",
    });
    const message = {
      id: "message-fixture",
      type: "message",
      role: "assistant",
      model: "fixture",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Hello." }],
      usage: { input_tokens: 100, output_tokens: 20 },
    };
    response.end(JSON.stringify(message));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  const sources: string[] = [];
  const models: string[] = [];
  const credentials: string[] = [];
  let headers: Record<string, string> = {};
  try {
    await loginAdmin(page);
    headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
    for (const index of [1, 2]) {
      const name = `bill-supplier-${index}-${suffix}`;
      const created = await page.request.post(GATEWAY + "/credentials", {
        headers,
        data: {
          credential_name: name,
          credential_values: {
            api_base: `http://127.0.0.1:${port}/v1`,
            api_key: "fixture",
            custom_llm_provider: "anthropic",
          },
        },
      });
      expect(created.status(), await created.text()).toBe(200);
      credentials.push(name);
      const model = `bill-model-${index}-${suffix}`;
      const deployment = await page.request.post(GATEWAY + "/model/new", {
        headers,
        data: {
          model_name: model,
          litellm_params: {
            model: "fixture",
            litellm_credential_name: name,
            custom_llm_provider: "anthropic",
            input_cost_per_token: 0.000001,
            output_cost_per_token: 0.000002,
          },
          model_info: {
            transport: "bypass_anthropic_messages",
            pricing_source: "manual",
            endpoint_types: ["messages"],
          },
        },
      });
      expect(deployment.status(), await deployment.text()).toBe(200);
      models.push((await deployment.json()).model_info.id);
      const call = await page.request.post(GATEWAY + "/v1/messages", {
        headers,
        data: { model, max_tokens: 20, messages: [{ role: "user", content: "Verify this supplier bill." }] },
      });
      expect(call.status(), await call.text()).toBe(200);
      const callID = call.headers()["x-litellm-call-id"];
      await expect
        .poll(async () => (await page.request.get(GATEWAY + "/spend/logs/ui/" + callID, { headers })).status())
        .toBe(200);
    }
    await stableGoto(page, "/reconciliation");
    await expect(page.getByRole("heading", { name: "对账", exact: true })).toBeVisible();
    sources.push(await createSource(page, "Source A " + suffix, credentials[0], "7"));
    await page.getByLabel("开始日期", { exact: true }).fill(day);
    await page.getByLabel("结束日期", { exact: true }).fill(day);
    await page.getByLabel("每美元 quota 数量（历史文件换算依据）", { exact: true }).fill("500000");
    const records = [
      {
        request_id: "supplier-request-20261201-18164533191410008268d9d6BjK9swhB",
        user_id: 7,
        token_id: 3,
        type: 2,
        created_at: Math.floor(now.getTime() / 1000),
        model_name: "fixture",
        quota: 70,
        prompt_tokens: 100,
        completion_tokens: 20,
        credential: "must-not-export",
      },
    ];
    await page.getByLabel("选择账单文件", { exact: true }).setInputFiles({
      name: "supplier-a.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(records)),
    });
    await expect(page.getByText(/已解析 1 条/)).toBeVisible();
    const runResponse = page.waitForResponse(
      (res) => res.url().endsWith(`/sources/${sources[0]}/runs`) && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "确认导入并核对", exact: true }).click();
    const response = await runResponse;
    expect(response.status(), await response.text()).toBe(200);
    const run = await response.json();
    expect(run.matched_count).toBe(1);
    expect(run.findings).toHaveLength(1);
    expect(run.findings[0].supplier_amount).toBe("0.00014");
    await expect(page.getByText("供应商记录 1 条，已关联 1 条。")).toBeVisible();
    await page.getByRole("button", { name: "清除筛选", exact: true }).click();
    // 真实长请求编号在窄屏仍有可读列宽；只在明细容器横滚，金额原文与导出不作舍入。
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 860, height: 900 });
    const requestCell = page.getByRole("cell", {
      name: /supplier-request-20261201-18164533191410008268d9d6BjK9swhB/,
    });
    await expect(requestCell).toBeVisible();
    const requestBox = await requestCell.boundingBox();
    expect(requestBox?.width, "长请求编号应保持至少160px可读宽度").toBeGreaterThanOrEqual(160);
    const ledgerTable = page
      .getByRole("region", { name: "核对结果", exact: true })
      .getByRole("table", { name: /^(Comparison records|对账记录)$/ });
    const overflow = await ledgerTable.evaluate((table) => ({
      content: table.scrollWidth,
      container: table.parentElement!.clientWidth,
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
    }));
    expect(overflow.content, "明细应在容器内横向滚动").toBeGreaterThan(overflow.container);
    expect(overflow.document, "不能把整个页面撑出视口").toBeLessThanOrEqual(overflow.viewport + 1);
    if (originalViewport) await page.setViewportSize(originalViewport);

    await expect(page.getByText("采集范围尚不完整，不能判断全部一致。").filter({ visible: true })).toBeVisible();
    await page.getByText("采集信息", { exact: true }).click();
    await expect(page.getByText("文件按账单内容指纹去重；相同内容不能证明只有一个原始计费事件。")).toBeVisible();
    await openCollection(page, "zh-CN", "file");
    const repeated = page.waitForResponse(
      (res) => res.url().endsWith(`/sources/${sources[0]}/runs`) && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "确认导入并核对", exact: true }).click();
    expect((await (await repeated).json()).id).toBe(run.id);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出证据", exact: true }).click();
    const stream = await (await download).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    const exported = Buffer.concat(chunks).toString();
    expect(exported).not.toContain("must-not-export");
    expect(JSON.parse(exported).id).toBe(run.id);
    expect(JSON.parse(exported).totals).toEqual(run.totals);
    expect(JSON.parse(exported).findings[0].supplier_amount).toBe(run.findings[0].supplier_amount);
    expect(JSON.parse(exported).findings[0].xhub_amount).toBe(run.findings[0].xhub_amount);

    // 人工动作只追加解释：核对金额、原始批次和实际余额均保持原样，版本冲突不能覆盖别人意见。
    await openFinding(page, records[0].request_id);
    await page.getByRole("tab", { name: "处理差异", exact: true }).click();
    const review = page.getByRole("region", { name: "人工差异处理", exact: true });
    await expect(review.getByText("尚无人工处理记录。")).toBeVisible();
    await review.getByLabel("理由与依据", { exact: true }).fill("上游 quota 舍入，保留原账单");
    const resolutionResponse = page.waitForResponse(
      (res) => res.url().endsWith(`/runs/${run.id}/resolutions`) && res.request().method() === "POST",
    );
    await review.getByRole("button", { name: "追加处理记录", exact: true }).click();
    const resolution = await resolutionResponse;
    expect(resolution.status(), await resolution.text()).toBe(200);
    const accepted = await resolution.json();
    expect(accepted.state).toBe("accepted");
    expect(accepted.actor.id).toBeTruthy();
    expect(accepted.created_at).toBeTruthy();
    await expect(review.getByText("处理状态：已确认合理差异 · 版本 1")).toBeVisible();
    const stale = await page.request.post(GATEWAY + `/reconciliation/runs/${run.id}/resolutions`, {
      headers,
      data: {
        finding_id: run.findings[0].id,
        action: "waiting_supplier",
        reason: "Stale decision must not persist",
        expected_revision: 0,
      },
    });
    expect(stale.status()).toBe(409);
    await review.getByLabel("处理动作", { exact: true }).selectOption("waiting_supplier");
    await review.getByLabel("理由与依据", { exact: true }).fill("等待供应商提供舍入规则");
    await review.getByRole("button", { name: "追加处理记录", exact: true }).click();
    await expect(review.getByText("处理状态：等待供应商 · 版本 2")).toBeVisible();
    await closeReconciliationDialog(page);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByText("Collection details", { exact: true }).click();
    await expect(
      page.getByText(
        "Files are deduplicated by bill content fingerprints. Identical content does not prove that there was only one original billing event.",
      ),
    ).toBeVisible();
    await openFinding(page, records[0].request_id, "en");
    await page.getByRole("tab", { name: "Review finding", exact: true }).click();
    const englishReview = page.getByRole("region", { name: "Manual review", exact: true });
    await expect(englishReview.getByText("等待供应商提供舍入规则")).toBeVisible();
    await englishReview.getByLabel("Review action", { exact: true }).selectOption("reopen");
    await englishReview.getByLabel("Reason and evidence", { exact: true }).fill("Supplier revised its explanation");
    await englishReview.getByRole("button", { name: "Append review record", exact: true }).click();
    await expect(englishReview.getByText("Review state: Open · Revision 3")).toBeVisible();
    const history = await page.request.get(
      GATEWAY + `/reconciliation/runs/${run.id}/resolutions?finding_id=${run.findings[0].id}&limit=2`,
      { headers },
    );
    const historyBody = await history.json();
    expect(historyBody.data).toHaveLength(2);
    expect(historyBody.latest.revision).toBe(3);
    expect(historyBody.next_before_revision).toBe(2);
    const unchanged = await page.request.get(GATEWAY + `/reconciliation/runs/${run.id}`, { headers });
    expect(await unchanged.json()).toEqual(run);
    await closeReconciliationDialog(page);
    await page.getByRole("button", { name: "中文", exact: true }).click();

    sources.push(await createSource(page, "Source B " + suffix, credentials[1], "8"));
    await openHistory(page, "zh-CN", undefined, false);
    await expect(page.getByText("此数据源尚无对账批次。", { exact: true }).filter({ visible: true })).toBeVisible();
    // 空历史入口保留模态窗供检查，先关闭再验证外层来源隔离和切换语言。
    await closeReconciliationDialog(page);
    await expect(page.getByRole("table", { name: /^(Comparison records|对账记录)$/ })).toHaveCount(0);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Reconciliation", exact: true })).toBeVisible();
    await page.getByLabel("Source", { exact: true }).selectOption(sources[0]);
    await openHistory(page, "en", run.id);
    await expect(page.getByText("1 supplier records; 1 linked.")).toBeVisible();
    await page.getByText("Collection details", { exact: true }).click();
    await expect(page.getByText("Imported file coverage has not been verified")).toBeVisible();
    await openCollection(page, "en", "file");
    await page
      .getByLabel("Choose billing file", { exact: true })
      .setInputFiles({ name: "invalid.json", mimeType: "application/json", buffer: Buffer.from("not valid JSON") });
    await expect(page.getByRole("alert").filter({ hasText: "Invalid billing file or record count." })).toHaveText(
      "Invalid billing file or record count.",
    );
    const persisted = await page.request.get(GATEWAY + "/reconciliation/runs/" + run.id, { headers });
    expect((await persisted.json()).matched_count).toBe(1);
    const audit = await page.request.get(GATEWAY + "/audit/logs?object_id=" + run.findings[0].id, { headers });
    const auditBody = await audit.json();
    expect(auditBody.total).toBe(3);
    expect(auditBody.audit_logs.every((row: { actor_id: string }) => !!row.actor_id)).toBe(true);
    // 真正导入45条独立流水，验证紧凑列表分页、空筛选恢复、窄屏侧栏和焦点回到原行。
    await openCollection(page, "en", "file");
    await page.getByLabel("Quota per USD (historical file conversion)", { exact: true }).fill("100000000000");
    const many = Array.from({ length: 45 }, (_, index) => ({
      ...records[0],
      request_id: index === 0 ? records[0].request_id : `workspace-bill-${index}`,
      user_id: index === 41 ? undefined : records[0].user_id,
      quota: index === 44 ? undefined : 14000001,
      created_at: index === 43 ? records[0].created_at - 86400 : records[0].created_at,
    }));
    await page.getByLabel("Choose billing file", { exact: true }).setInputFiles({
      name: "workspace.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(many)),
    });
    const workspaceResponse = page.waitForResponse(
      (res) => res.url().endsWith(`/sources/${sources[0]}/runs`) && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Confirm import and reconcile", exact: true }).click();
    const workspaceRun = await workspaceResponse;
    expect(workspaceRun.status(), await workspaceRun.text()).toBe(200);
    const workspaceData = await workspaceRun.json();
    const linkedFinding = workspaceData.findings.find(
      (finding: { request_id: string }) => finding.request_id === records[0].request_id,
    );
    expect(Math.abs(Number(linkedFinding.difference))).toBeGreaterThan(0);
    expect(Math.abs(Number(linkedFinding.difference))).toBeLessThan(0.000001);
    // 精度内尾差退出待核查，按完整批次统一汇总；原始后端状态和导出继续保留精确证据。
    await expect(page.getByRole("group", { name: "Bill relationship", exact: true }).getByRole("button")).toHaveCount(
      3,
    );
    await expect(page.getByRole("button", { name: /^Supplier-only bills\s*43$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Matched bills\s*1$/ })).toBeVisible();
    await expect(page.getByText(/1 minor differences ignored/)).toBeVisible();
    await page.getByLabel("Amount status", { exact: true }).selectOption("equal");
    await page.getByLabel("Filter by model, request, attempt or supplier", { exact: true }).fill(records[0].request_id);
    await expect(
      page
        .getByRole("table", { name: /^(Comparison records|对账记录)$/ })
        .getByText("Amount difference", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page
        .getByRole("table", { name: /^(Comparison records|对账记录)$/ })
        .getByLabel("Within precision", { exact: true }),
    ).toHaveText("0");
    await page.getByRole("button", { name: "View evidence", exact: true }).click();
    const preciseDrawer = page.getByRole("dialog", { name: "Bill details", exact: true });
    await expect(preciseDrawer).not.toContainText("Amount difference");
    await preciseDrawer.getByText("Original recorded amounts", { exact: true }).click();
    await expect(preciseDrawer.getByText(linkedFinding.difference + " USD", { exact: true })).toBeVisible();
    await closeReconciliationDialog(page);
    const precisionExport = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export evidence", exact: true }).click();
    const precisionStream = await (await precisionExport).createReadStream();
    const precisionChunks: Buffer[] = [];
    for await (const chunk of precisionStream!) precisionChunks.push(Buffer.from(chunk));
    expect(JSON.parse(Buffer.concat(precisionChunks).toString())).toEqual(workspaceData);
    expect(linkedFinding.status).toBe("difference");
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(
      page.getByRole("table", { name: /^(Comparison records|对账记录)$/ }).getByLabel("精度内一致", { exact: true }),
    ).toHaveText("0");
    await expect(page.getByText(/已忽略 1 条微小差额/)).toBeVisible();
    await page.getByRole("button", { name: "English", exact: true }).click();
    // 上游单边缺配对与上游账单自身缺金额必须分开；列表、详情及原值按同一含义显示，原批次不变。
    for (const locale of ["en", "zh-CN"] as const) {
      if (locale === "zh-CN") await page.getByRole("button", { name: "中文", exact: true }).click();
      const en = locale === "en";
      for (const index of [42, 44]) {
        const unmatchedDrawer = await openFinding(page, `workspace-bill-${index}`, locale);
        await expect(
          unmatchedDrawer
            .getByText(en ? "No matching XHub bill" : "未匹配 XHub 账单", { exact: true })
            .filter({ visible: true }),
        ).toHaveCount(1);
        await expect(
          unmatchedDrawer.getByText(en ? "Cannot compare" : "无法比较", { exact: true }).filter({ visible: true }),
        ).toHaveCount(1);
        await expect(
          unmatchedDrawer.getByText(en ? /Check for direct upstream calls/ : /请核对是否直接调用了上游/),
        ).toBeVisible();
        await unmatchedDrawer.getByText(en ? "Original recorded amounts" : "查看原始记账金额", { exact: true }).click();
        await expect(
          unmatchedDrawer
            .getByText(en ? "No matching XHub bill" : "未匹配 XHub 账单", { exact: true })
            .filter({ visible: true }),
        ).toHaveCount(2);
        await expect(
          unmatchedDrawer.getByText(en ? "Unknown" : "未知", { exact: true }).filter({ visible: true }),
        ).toHaveCount(index === 44 ? 2 : 0);
        await closeReconciliationDialog(page);
        const unmatchedRow = page
          .getByRole("table", { name: /^(Comparison records|对账记录)$/ })
          .getByRole("row")
          .filter({ has: page.getByText(`workspace-bill-${index}`, { exact: true }) });
        await expect(unmatchedRow).toContainText(en ? "No matching XHub bill" : "未匹配 XHub 账单");
        await expect(unmatchedRow).toContainText(en ? "Cannot compare" : "无法比较");
        await expect(unmatchedRow.getByText(en ? "Unknown" : "未知", { exact: true })).toHaveCount(
          index === 44 ? 1 : 0,
        );
      }
    }
    expect(
      await (await page.request.get(GATEWAY + `/reconciliation/runs/${workspaceData.id}`, { headers })).json(),
    ).toEqual(workspaceData);
    // 缺账号不能伪装成正常范围外：真实摘要给出 missing_account，仍保留待核查；早于账期才正常排除。
    const scopeResponse = await page.request.get(GATEWAY + `/reconciliation/runs/${workspaceData.id}/review-summary`, {
      headers,
    });
    expect(scopeResponse.status(), await scopeResponse.text()).toBe(200);
    const scopeSummary = await scopeResponse.json();
    const missingAccount = workspaceData.findings.find(
      (finding: { request_id: string }) => finding.request_id === "workspace-bill-41",
    );
    const earlier = workspaceData.findings.find(
      (finding: { request_id: string }) => finding.request_id === "workspace-bill-43",
    );
    expect(scopeSummary.scope_reasons[missingAccount.id]).toContain("missing_account");
    expect(scopeSummary.scope_reasons[earlier.id]).toEqual(["before_period"]);
    await page.getByLabel("金额状态", { exact: true }).selectOption("pending");
    await page.getByLabel("筛选模型、请求、尝试或供应商", { exact: true }).fill("workspace-bill-41");
    await expect(page.getByRole("table", { name: /^(Comparison records|对账记录)$/ })).toContainText(
      "workspace-bill-41",
    );
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByLabel("Filter by model, request, attempt or supplier", { exact: true }).fill("");
    await page.getByText("Excluded collection records (1)", { exact: true }).and(page.locator("summary")).click();
    await expect(page.getByText(/1 minor differences ignored/)).toBeVisible();
    const excludedTable = page.getByRole("table", { name: "Excluded collection records", exact: true });
    await expect(excludedTable.getByRole("row")).toHaveCount(2);
    await expect(excludedTable).toContainText("Before this billing window");
    await expect(excludedTable.getByText("Unknown", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "中文", exact: true }).click();
    const excludedChinese = page.getByRole("table", { name: "采集时排除的记录", exact: true });
    await expect(page.getByText(/这些采集记录不属于所选账期、账号、Key/)).toBeVisible();
    await expect(excludedChinese).toContainText("早于本次账期");
    await excludedChinese.getByRole("button", { name: "查看证据", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("早于本次账期");
    await expect(page.getByRole("dialog")).toContainText("记录时间：");
    await expect(page.getByRole("dialog")).toContainText("时区：UTC");
    await closeReconciliationDialog(page);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    const table = page.getByRole("table", { name: "Comparison records", exact: true });
    await expect(table.getByRole("row")).toHaveCount(21);
    await page.getByRole("button", { name: "Next page", exact: true }).click();
    await expect(page.getByText("Page 2 / 3 · 44 records", { exact: true })).toBeVisible();
    await page.getByLabel("Filter by model, request, attempt or supplier", { exact: true }).fill("no such record");
    await expect(page.getByText("No matching records", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "View all records", exact: true }).click();
    await expect(page.getByText("Page 1 / 3 · 44 records", { exact: true })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("workspace-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 768, height: 1024 });
    const evidenceButton = table.getByRole("button", { name: "View evidence", exact: true }).first();
    await evidenceButton.click();
    const drawer = page.getByRole("dialog", { name: "Bill details", exact: true });
    await expect(drawer).toBeVisible();
    expect((await drawer.boundingBox())!.width).toBeLessThanOrEqual(768);
    await drawer.getByRole("tab", { name: "Raw evidence", exact: true }).click();
    await expect(drawer.locator("pre")).toBeVisible();
    await closeReconciliationDialog(page);
    await expect(drawer).toHaveCount(0);
    await expect(evidenceButton).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    const sourceBounds = await page.getByRole("combobox", { name: "Source", exact: true }).boundingBox();
    expect(sourceBounds!.width).toBeGreaterThan(140);
    expect(sourceBounds!.x + sourceBounds!.width).toBeLessThanOrEqual(390);
    const tabLayout = await page.getByRole("tablist").evaluate((element) => ({
      overflow: getComputedStyle(element).overflowY,
      width: element.getBoundingClientRect().width,
      screen: window.innerWidth,
    }));
    expect(tabLayout.overflow).toBe("visible");
    expect(tabLayout.width).toBeLessThanOrEqual(tabLayout.screen);
    await expect(page.getByRole("tab", { name: "Pricing reference", exact: true })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Reconciliation runs", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Saved collections", exact: true }).click();
    const savedCollections = page.getByRole("dialog", { name: "Saved collections", exact: true });
    expect((await savedCollections.boundingBox())!.width).toBeLessThanOrEqual(390);
    expect(
      await savedCollections
        .getByRole("combobox", { name: "Reconciliation runs", exact: true })
        .locator("option:checked")
        .textContent(),
    ).not.toContain(workspaceData.id.slice(0, 6));
    await closeReconciliationDialog(page);
    await page.screenshot({ path: test.info().outputPath("workspace-mobile.png"), fullPage: true });
    if (originalViewport) await page.setViewportSize(originalViewport);
    await stableGoto(page, "/audit-logs");
    await page.getByTestId("datatable-filters-trigger").click();
    await page.getByPlaceholder("Enter object ID…").fill(run.findings[0].id);
    await page.getByRole("button", { name: "Apply Filters", exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: "Accept explained difference" })).toHaveCount(1);
    await expect(page.getByRole("row").filter({ hasText: "Reopen difference review" })).toHaveCount(1);
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: "确认合理差异" })).toHaveCount(1);
    await expect(page.getByRole("row").filter({ hasText: "等待供应商说明" })).toHaveCount(1);
  } finally {
    for (const id of sources)
      expect((await page.request.delete(GATEWAY + "/reconciliation/sources/" + id, { headers })).status()).toBe(200);
    for (const id of models)
      expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status()).toBe(200);
    for (const name of credentials)
      expect(
        (await page.request.delete(GATEWAY + "/credentials/" + encodeURIComponent(name), { headers })).status(),
      ).toBe(200);
    upstream.closeAllConnections();
    await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
  }
});
