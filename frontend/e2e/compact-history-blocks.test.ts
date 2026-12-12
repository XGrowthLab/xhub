import { expect, test } from "@playwright/test";
import { CONSOLE_HTTP, loginAdmin, sessionBearer, stableGoto } from "./helpers";
import { historyReuseReferences } from "./compact-history-assertions";
import { runStorageSQL } from "./storage-maintenance";
import { translate } from "../src/i18n/translate";

/** 统计当前隔离库内有实际压缩收益的块。供多轮场景比较增量，不读取对话内容，库随运行器清理。 */
function compressedBlocks() {
  return Number(runStorageSQL("SELECT count(*) FROM conversation_history_blocks WHERE compressed AND raw_size > octet_length(payload);"));
}

// 只在分块开启时验证真实的压缩读写。灰度套件单独覆盖未命中账号的旧格式。
test.skip(process.env.XHUB_COMPACT_HISTORY !== "1", "Requires compact history");

// 通过已登录的控制台代理发两轮对话。首轮请求和回复都是长块；次轮严格上游检查原文顺序及内容。
// 语言来自用例，页面由 Playwright 关闭，账单、用户、分块和清单由私有 schema 回收。
for (const locale of ["en", "zh-CN"] as const) test("Independent history blocks " + locale, async ({ page }) => {
  await loginAdmin(page);
  if (locale === "en") await page.getByRole("button", { name: translate("zh-CN", "language.en"), exact: true }).click();
  await stableGoto(page, "/playground");
  await expect(page.getByPlaceholder(translate(locale, "Select a Model"), { exact: true })).toBeVisible();
  const bearer = await sessionBearer(page);
  const marker = "project-" + Date.now() + "-" + "green-".repeat(100);
  const count = compressedBlocks();
  const reused = historyReuseReferences();
  const prompts = [
    "Remember the project marker " + marker + ". Reply with only that marker.",
    "What project marker did I give you? Reply with only the marker.",
  ];
  // 严格上游要求 system 指令。控制台代理携带当前会话，首轮取真实 ID，续聊只上送新增问题。
  let parent = "";
  let call = "";
  for (const [turn, input] of prompts.entries()) {
    const data = {
      model: "e2e-codex-agent", instructions: "Return the project marker.", input, stream: false,
      store: false, ...(parent ? { previous_response_id: parent } : {}),
    };
    // 便携模式的域名只在浏览器内生效，使用控制台的实际监听地址走同一条 /gw 路由。
    const url = new URL("/gw/v1/responses", CONSOLE_HTTP);
    const response = await page.request.post(url.href, { headers: { Authorization: "Bearer " + bearer }, data });
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.output[0].content[0].text).toBe(marker);
    expect(body.id).toBeTruthy();
    expect(body.id).not.toBe(parent);
    parent = body.id;
    call = response.headers()["x-litellm-call-id"] ?? "";
    expect(call).toBeTruthy();
    if (!turn) await expect.poll(compressedBlocks).toBeGreaterThanOrEqual(count + 2);
  }
  await expect.poll(historyReuseReferences).toBeGreaterThanOrEqual(reused + 2);
  await stableGoto(page, "/logs");
  await page.getByPlaceholder(/按 ID 搜索日志|Search logs by ID/).fill(call);
  await page.getByRole("row").filter({ hasText: call }).click();
  await expect(page.getByRole("dialog")).toContainText("e2e-codex-agent");
});
