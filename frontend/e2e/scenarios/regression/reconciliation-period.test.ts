import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";
import type { PeriodSnapshot } from "../../../src/components/reconciliation/period";

/** 分别以 NewAPI/Sub2API 公开账单契约验证真实推理→入账→日周月采集→三关系→历史导出。
 * 仅供应商服务为本地可控 HTTP，XHub 页面/路由/队列/数据库均真实；每项 finally 删除资源并关闭服务，隔离 schema 收尾清理账单。 */
for (const platform of ["newapi", "sub2api"] as const) {
  test(`natural billing periods do not double count ${platform} snapshots`, async ({ page }) => {
    test.setTimeout(120_000);
    const suffix = `${platform}-${Date.now()}`;
    const supplier = `period-supplier-${suffix}`;
    const model = `period-model-${suffix}`;
    const upstreamID = `period-request-${suffix}`;
    const now = new Date();
    const day = new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
    const upstream = createServer((request, response) => {
      request.resume();
      response.setHeader("Content-Type", "application/json");
      const path = new URL(request.url || "/", "http://localhost").pathname;
      const newapiRecord = {
        id: 1,
        request_id: upstreamID,
        user_id: 7,
        token_id: 3,
        type: 2,
        created_at: Math.floor(now.getTime() / 1000),
        model_name: "fixture",
        quota: 7,
        prompt_tokens: 10,
        completion_tokens: 2,
      };
      if (path === "/api/status")
        return void response.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000 } }));
      if (path === "/api/log/self/export")
        return void response.end(
          `${JSON.stringify(newapiRecord)}\n${JSON.stringify({ success: true, data: { count: 1 } })}\n`,
        );
      if (path === "/api/log/self")
        return void response.end(JSON.stringify({ success: true, data: { items: [newapiRecord], total: 1 } }));
      if (path === "/api/v1/auth/me") return void response.end(JSON.stringify({ code: 0, data: { id: 7 } }));
      if (path === "/api/v1/usage")
        return void response.end(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  id: 1,
                  user_id: 7,
                  api_key_id: 3,
                  request_id: `client:${upstreamID}`,
                  created_at: now.toISOString(),
                  model: "fixture",
                  actual_cost: "0.000014",
                  total_cost: "0.000014",
                  input_tokens: 10,
                  output_tokens: 2,
                },
              ],
              total: 1,
            },
          }),
        );
      response.setHeader("X-Oneapi-Request-Id", upstreamID);
      response.setHeader("X-Client-Request-ID", upstreamID);
      response.end(
        JSON.stringify({
          id: `msg_${suffix}`,
          type: "message",
          role: "assistant",
          model: "fixture",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Hello." }],
          usage: { input_tokens: 10, output_tokens: 2 },
        }),
      );
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    let headers: Record<string, string> = {};
    let sourceID = "",
      modelID = "",
      credentialCreated = false;
    try {
      await loginAdmin(page);
      headers = { Authorization: `Bearer ${await sessionBearer(page)}` };
      const credential = await page.request.post(GATEWAY + "/credentials", {
        headers,
        data: {
          credential_name: supplier,
          credential_values: { api_base: base + "/v1", api_key: "fixture", custom_llm_provider: "anthropic" },
        },
      });
      expect(credential.status(), await credential.text()).toBe(200);
      credentialCreated = true;
      const deployment = await page.request.post(GATEWAY + "/model/new", {
        headers,
        data: {
          model_name: model,
          litellm_params: {
            model: "fixture",
            litellm_credential_name: supplier,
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
      modelID = (await deployment.json()).model_info.id;
      const inference = await page.request.post(GATEWAY + "/v1/messages", {
        headers,
        data: {
          model,
          max_tokens: 2,
          messages: [{ role: "user", content: "Verify natural-period reconciliation without changing billing." }],
        },
      });
      expect(inference.status(), await inference.text()).toBe(200);
      const callID = inference.headers()["x-litellm-call-id"];
      await expect
        .poll(async () => (await page.request.get(`${GATEWAY}/spend/logs/ui/${callID}`, { headers })).status())
        .toBe(200);
      const billBefore = await (await page.request.get(`${GATEWAY}/spend/logs/ui/${callID}`, { headers })).json();
      const source = await page.request.post(GATEWAY + "/reconciliation/sources", {
        headers,
        data: {
          name: `Period ${suffix}`,
          platform,
          base_url: base,
          account_id: "7",
          upstream_key_ids: ["3"],
          supplier_ids: [supplier],
          timezone: "Asia/Shanghai",
          credential: "fixture-billing-credential",
        },
      });
      expect(source.status(), await source.text()).toBe(200);
      sourceID = (await source.json()).id;
      // 预先保存重叠的分钟窗口；自然账期只能重新采集完整窗口，不能将此金额叠加。
      const historical = await page.request.post(`${GATEWAY}/reconciliation/sources/${sourceID}/runs`, {
        headers,
        data: {
          from: new Date(now.getTime() - 60_000).toISOString(),
          to: new Date(Date.now() + 1_000).toISOString(),
        },
      });
      expect(historical.status(), await historical.text()).toBe(200);
      const oldRun = await historical.json();
      const oldExport = await (
        await page.request.get(`${GATEWAY}/reconciliation/runs/${oldRun.id}/export`, { headers })
      ).json();
      await stableGoto(page, "/reconciliation");
      await page.getByLabel("数据源", { exact: true }).selectOption(sourceID);
      await page.getByLabel("账期日期", { exact: true }).fill(day);
      await expect(page.getByText(/本期尚无完整范围的采集快照/)).toBeVisible();
      expect(await page.getByRole("table", { name: "对账记录", exact: true }).count()).toBe(0);

      const snapshots: PeriodSnapshot[] = [];
      for (const [granularity, label] of [
        ["day", "日"],
        ["week", "周"],
        ["month", "月"],
      ] as const) {
        await page.getByRole("button", { name: label, exact: true }).click();
        await expect(page.getByText(/本期尚无完整范围的采集快照/)).toBeVisible();
        const queued = page.waitForResponse(
          (response) => response.url().endsWith(`/sources/${sourceID}/jobs`) && response.request().method() === "POST",
        );
        await page.getByRole("button", { name: "同步本期账单", exact: true }).click();
        const queuedResponse = await queued;
        expect(queuedResponse.status(), await queuedResponse.text()).toBe(202);
        const jobID = (await queuedResponse.json()).id;
        await expect
          .poll(
            async () =>
              (await (await page.request.get(`${GATEWAY}/reconciliation/jobs/${jobID}`, { headers })).json()).state,
          )
          .toBe("succeeded");
        await expect(page.getByText(/截至 .* 的账单 · 本期尚未结束/)).toBeVisible();
        const period = await page.request.get(
          `${GATEWAY}/reconciliation/sources/${sourceID}/period?granularity=${granularity}&date=${day}`,
          { headers },
        );
        expect(period.status(), await period.text()).toBe(200);
        const result: PeriodSnapshot = await period.json();
        snapshots.push(result);
        expect(result.coverage).toBe("as_of");
        expect(result.period.date).toBe(day);
        expect(result.period.timezone).toBe("Asia/Shanghai");
        expect(result.run?.matched_count).toBe(1);
        expect(result.run?.record_count).toBe(1);
        expect(Number(result.run?.totals.supplier_usd)).toBeCloseTo(0.000014, 12);
        expect(Number(result.run?.totals.xhub_usd)).toBeCloseTo(0.000014, 12);
        expect(result.run?.id).not.toBe(oldRun.id);
        // 六位金额在汇总与明细一致；后台仍保留原始高精度，后续导出和账本断言验证未被显示舍入。
        await expect(page.getByRole("group", { name: "供应商账单", exact: true })).toContainText("0.000014");
        await page.getByRole("button", { name: /^双方匹配账单\s*1$/ }).click();
        await expect(
          page.getByRole("table", { name: "对账记录", exact: true }).getByRole("row", { name: new RegExp(upstreamID) }),
        ).toBeVisible();
        const relationship = page.getByRole("group", { name: "账单关系", exact: true });
        await expect(relationship.getByRole("button")).toHaveCount(3);
        // 查看采集/数据源再返回，所选日期、粒度与真实账单必须保留；不能悄悄跳回默认昨日空账。
        for (const tab of ["采集与计划", "数据源"]) {
          await page.getByRole("tab", { name: tab, exact: true }).click();
          await page.getByRole("tab", { name: "核对结果", exact: true }).click();
          await expect(page.getByLabel("账期日期", { exact: true })).toHaveValue(day);
          await expect(page.getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-pressed", "true");
          await expect(page.getByRole("group", { name: "供应商账单", exact: true })).toContainText("0.000014");
        }
      }
      expect(new Set(snapshots.map((item) => item.run?.id)).size).toBe(3);
      const dayStart = new Date(`${day}T00:00:00+08:00`).getTime();
      expect(Date.parse(snapshots[0].period.from)).toBe(dayStart);
      expect(Date.parse(snapshots[0].period.to) - dayStart).toBe(86_400_000);
      expect(Date.parse(snapshots[1].period.to) - Date.parse(snapshots[1].period.from)).toBe(7 * 86_400_000);
      expect(new Date(Date.parse(snapshots[2].period.from) + 8 * 3_600_000).getUTCDate()).toBe(1);

      // 同一账期重复同步只能刷新采集时刻，不得把原始记录和金额再累计一遍。
      await page.getByRole("button", { name: "日", exact: true }).click();
      await expect(page.getByText(/截至 .* 的账单 · 本期尚未结束/)).toBeVisible();
      const repeated = page.waitForResponse(
        (response) => response.url().endsWith(`/sources/${sourceID}/jobs`) && response.request().method() === "POST",
      );
      await page.getByRole("button", { name: "同步本期账单", exact: true }).click();
      const repeatedID = (await (await repeated).json()).id;
      await expect
        .poll(
          async () =>
            (await (await page.request.get(`${GATEWAY}/reconciliation/jobs/${repeatedID}`, { headers })).json()).state,
        )
        .toBe("succeeded");
      const repeatedDay: PeriodSnapshot = await (
        await page.request.get(`${GATEWAY}/reconciliation/sources/${sourceID}/period?granularity=day&date=${day}`, {
          headers,
        })
      ).json();
      expect(repeatedDay.run?.totals).toEqual(snapshots[0].run?.totals);
      expect(repeatedDay.run?.id).toBe(snapshots[0].run?.id);
      expect(Date.parse(repeatedDay.collected_at!)).toBeGreaterThanOrEqual(Date.parse(snapshots[0].collected_at!));
      await page.getByRole("button", { name: "English", exact: true }).click();
      await expect(page.getByRole("button", { name: "Sync this period", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: /^Matched bills\s*1$/ })).toBeVisible();
      await page.getByRole("button", { name: "Saved collections", exact: true }).click();
      await page.getByRole("combobox", { name: "Reconciliation runs", exact: true }).selectOption(oldRun.id);
      await page.getByRole("button", { name: "View selected snapshot", exact: true }).click();
      await expect(page.getByText(/Viewing a historical collection window/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Back to day / week / month" })).toBeVisible();
      expect(
        await (await page.request.get(`${GATEWAY}/reconciliation/runs/${oldRun.id}/export`, { headers })).json(),
      ).toEqual(oldExport);
      expect(await (await page.request.get(`${GATEWAY}/spend/logs/ui/${callID}`, { headers })).json()).toEqual(
        billBefore,
      );
      await page.getByRole("button", { name: "Back to day / week / month" }).click();
      await expect(page.getByLabel("Billing period date", { exact: true })).toHaveValue(day);
      // 未来账期显示明确空态，不触发采集或显示零费用。
      const future = new Date(now.getTime() + 40 * 86_400_000).toISOString().slice(0, 10);
      await page.getByLabel("Billing period date", { exact: true }).fill(future);
      await expect(page.getByText(/This period has not started\. Bills can be collected/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Sync this period", exact: true })).toBeDisabled();
    } finally {
      if (sourceID)
        expect((await page.request.delete(`${GATEWAY}/reconciliation/sources/${sourceID}`, { headers })).status()).toBe(
          200,
        );
      if (modelID)
        expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: modelID } })).status()).toBe(
          200,
        );
      if (credentialCreated)
        expect(
          (await page.request.delete(`${GATEWAY}/credentials/${encodeURIComponent(supplier)}`, { headers })).status(),
        ).toBe(200);
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
}
