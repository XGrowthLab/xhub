import { openCollection } from "../../reconciliation-source";
import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";
import { runStorageSQL } from "../../storage-maintenance";

/** 验证管理员编辑启用计划保留正在采集的窗口、范围失效明确暂停、坏行不阻断健康来源。
 * 使用真实浏览器、后台和账单 HTTP；SQL 只推进隔离 schema 的计划时钟，finally 释放网络并删除测试数据。 */
test("reconciliation schedules preserve in-flight bills and isolate invalid plans", async ({ page }) => {
  const suffix = String(Date.now());
  const supplier = "schedule-" + suffix;
  let release: (() => void) | undefined;
  let entered = false;
  let hold = true;
  const upstream = createServer(async (request, response) => {
    request.resume();
    if (request.url?.startsWith("/api/status")) {
      response.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000 } }));
      return;
    }
    if (hold) {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    response.end(JSON.stringify({ success: true, data: { count: 0 } }) + "\n");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const base = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;
  let sourceID = "";
  let headers: Record<string, string> = {};
  const brokenID = "broken-schedule-" + suffix;
  try {
    await loginAdmin(page);
    headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
    expect(
      (await page.request.post(GATEWAY + "/credentials", { headers, data: { credential_name: supplier } })).status(),
    ).toBe(200);
    const sourceBody = {
      name: supplier,
      platform: "newapi",
      base_url: base,
      account_id: "7",
      supplier_ids: [supplier],
      timezone: "UTC",
      credential: "fixture-pat",
    };
    const created = await page.request.post(GATEWAY + "/reconciliation/sources", { headers, data: sourceBody });
    expect(created.status()).toBe(200);
    sourceID = (await created.json()).id;
    expect(sourceID).toMatch(/^[a-f0-9]+$/);
    await stableGoto(page, "/reconciliation");
    await page.getByLabel("数据源", { exact: true }).selectOption(sourceID);
    await openCollection(page, "zh-CN", "schedule");
    const enabled = page.getByRole("checkbox", { name: "启用每日采集", exact: true });
    await enabled.check();
    await page.getByRole("button", { name: "保存采集计划", exact: true }).click();
    await expect(page.getByText("采集计划已保存。", { exact: true })).toBeVisible();
    // 把已经经用户保存的计划推进到当前整秒，不模拟采集器、网络、费用或任务状态。
    runStorageSQL(
      `UPDATE kv SET body=(body::jsonb || jsonb_build_object('next_run', to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"')))::text WHERE kind='reconciliation_schedule' AND id='${sourceID}';`,
    );
    await expect.poll(() => entered).toBe(true);
    await page.getByLabel("复查前几天（1–31）", { exact: true }).fill("4");
    await page.getByRole("button", { name: "保存采集计划", exact: true }).click();
    await expect(page.getByText("采集计划已保存。", { exact: true })).toBeVisible();
    hold = false;
    release?.();
    await expect(page.getByText(/采集完成 · 已尝试 1 次/)).toBeVisible();
    let jobs = (
      await (await page.request.get(GATEWAY + "/reconciliation/jobs?source_id=" + sourceID, { headers })).json()
    ).data;
    expect(jobs).toHaveLength(1);
    expect(jobs[0].state).toBe("succeeded");
    const run = await (await page.request.get(GATEWAY + "/reconciliation/runs/" + jobs[0].run_id, { headers })).json();
    expect(run.collection_complete).toBe(true);
    expect(
      (
        await page.request.put(GATEWAY + "/reconciliation/sources/" + sourceID, {
          headers,
          data: { ...sourceBody, upstream_key_ids: ["changed"] },
        })
      ).status(),
    ).toBe(200);
    runStorageSQL(
      `UPDATE kv SET body=(body::jsonb || jsonb_build_object('next_run', to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"')))::text WHERE kind='reconciliation_schedule' AND id='${sourceID}';`,
    );
    await expect(
      page.getByText("计划已暂停。请核对来源，重新勾选启用每日采集并保存计划。", { exact: true }),
    ).toBeVisible();
    await expect(enabled).not.toBeChecked();
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(
      page.getByText(
        "The schedule is paused. Review the source, enable daily collection again, and save the schedule.",
        { exact: true },
      ),
    ).toBeVisible();
    // 故意损坏另一个来源的元数据；健康来源的真实手动采集必须仍能经过后台发布结果。
    runStorageSQL(
      `INSERT INTO kv(kind,id,body) VALUES ('reconciliation_schedule','${brokenID}','{"source_id":"${brokenID}","hour":{}}');`,
    );
    const day = new Date().toISOString().slice(0, 10);
    await page.getByLabel("Start date", { exact: true }).fill(day);
    await page.getByLabel("End date", { exact: true }).fill(day);
    await page.getByRole("button", { name: "Sync and reconcile", exact: true }).click();
    await expect
      .poll(async () => {
        jobs = (
          await (await page.request.get(GATEWAY + "/reconciliation/jobs?source_id=" + sourceID, { headers })).json()
        ).data;
        return jobs.filter((job: { state: string }) => job.state === "succeeded").length;
      })
      .toBe(2);
    expect(
      Number(
        runStorageSQL(
          `SELECT count(*) FROM audit_logs WHERE action='reconciliation.storage.corrupt' AND object_id='${brokenID}';`,
        ),
      ),
    ).toBe(1);
    await stableGoto(page, "/audit-logs");
    await expect(page.getByRole("row").filter({ hasText: "Isolate corrupt reconciliation record" })).toHaveCount(1);
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: "隔离损坏的对账记录" })).toHaveCount(1);
    runStorageSQL(
      `INSERT INTO kv(kind,id,body) VALUES ('reconciliation_job','own-broken-${suffix}','{"id":"own-broken-${suffix}","source_id":"${sourceID}","attempts":{}}');`,
    );
    await stableGoto(page, "/reconciliation");
    await page.getByLabel("数据源", { exact: true }).selectOption(sourceID);
    await openCollection(page);
    page.once("dialog", (dialog) => dialog.accept());
    const deleted = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" && response.url().endsWith("/reconciliation/sources/" + sourceID),
    );
    await page.getByRole("tab", { name: "数据源", exact: true }).click();
    await page.getByRole("button", { name: "删除数据源", exact: true }).click();
    expect((await deleted).status()).toBe(200);
    sourceID = "";
  } finally {
    hold = false;
    release?.();
    runStorageSQL(`DELETE FROM kv WHERE kind='reconciliation_schedule' AND id='${brokenID}';`);
    if (sourceID)
      expect((await page.request.delete(GATEWAY + "/reconciliation/sources/" + sourceID, { headers })).status()).toBe(
        200,
      );
    if (Object.keys(headers).length)
      expect((await page.request.delete(GATEWAY + "/credentials/" + supplier, { headers })).status()).toBe(200);
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
