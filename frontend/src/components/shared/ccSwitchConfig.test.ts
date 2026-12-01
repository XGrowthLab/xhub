import { describe, expect, it } from "vitest";
import { ccSwitchChoices, ccSwitchImportLink } from "./ccSwitchConfig";

describe("CC Switch provider configuration", () => {
  /** 前置包含标准、原生透传和重复绑定的目录；按标准端点而非品牌名称过滤，不改变输入；无测试资源。 */
  it("selects clients using only the available standard endpoints", () => {
    const options = ccSwitchChoices([
      { id: "alias", endpoints: [{ endpoint_id: "messages" }, { endpoint_id: "responses" }] },
      { id: "alias", endpoints: [{ endpoint_id: "responses" }] },
      { id: "chat-only", endpoints: [{ endpoint_id: "chat" }] },
      { id: "google", endpoints: [{ endpoint_id: "gemini" }] },
      { id: "native-only", endpoints: [{ endpoint_id: "bypass:openai-responses" }] },
      { id: "no-protocol" },
    ]);
    expect(options.map(({ client, models }) => [client.app, models])).toEqual([
      ["codex", ["alias"]], ["claude", ["alias"]], ["gemini", ["google"]], ["opencode", ["chat-only"]],
    ]);
    expect(ccSwitchChoices([])).toEqual([]);
  });

  /** 前置带反代前缀的 URL、中文别名和特殊字符；确认四种链接经解析后保留原参数，不访问真实协议处理程序。 */
  it.each([
    ["codex", "responses", "/v1", "openai_responses"],
    ["claude", "messages", "", "anthropic"],
    ["gemini", "gemini", "", "gemini_native"],
    ["opencode", "chat", "/v1", "openai_chat"],
  ])("builds a %s provider with the correct endpoint", (app, endpoint, suffix, format) => {
    const model = "vendor/demo";
    const [{ client }] = ccSwitchChoices([{ id: model, endpoints: [{ endpoint_id: endpoint }] }]);
    const base = "https://gateway.example.test/prefix";
    const secret = "sk-example+&=";
    const config = { root: base, client, model, alias: "团队 & 测试", secret };
    const url = new URL(ccSwitchImportLink(config));
    expect([url.protocol, url.hostname, url.pathname]).toEqual(["ccswitch:", "v1", "/import"]);
    const expected = {
      app, resource: "provider", endpoint: base + suffix, apiFormat: format,
      apiKey: secret, model, name: "XHub · 团队 & 测试",
    };
    expect(Object.fromEntries(url.searchParams)).toMatchObject(expected);
    if (app === "claude") {
      expect(Object.fromEntries(url.searchParams)).toMatchObject({ haikuModel: model, sonnetModel: model, opusModel: model });
    }
  });
});
