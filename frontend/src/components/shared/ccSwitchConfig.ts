import type { CcSwitchModel } from "@/lib/http/ccSwitchModels";

// 使用标准前门的端点 ID，避免按模型名猜供应商，也不会把 Bypass 路径误当作标准路径。
const clients = [
  { app: "codex", title: "Codex", endpointId: "responses", format: "openai_responses", suffix: "/v1" },
  { app: "claude", title: "Claude Code", endpointId: "messages", format: "anthropic", suffix: "" },
  { app: "gemini", title: "Gemini CLI", endpointId: "gemini", format: "gemini_native", suffix: "" },
  { app: "opencode", title: "OpenCode", endpointId: "chat", format: "openai_chat", suffix: "/v1" },
] as const;

export type CcSwitchClient = (typeof clients)[number];

/** 把已鉴权的模型发现结果整理成可选客户端及模型；排除缺少标准端点的模型。弹窗使用，不改变原数据。 */
export function ccSwitchChoices(models: CcSwitchModel[]) {
  return clients.flatMap((client) => {
    const ids = models.filter((model) => model.id && model.endpoints?.some((entry) => entry.endpoint_id === client.endpointId))
      .map((model) => model.id);
    return ids.length ? [{ client, models: [...new Set(ids)].sort() }] : [];
  });
}

/** 构造 CC Switch 官方本地导入 URL。接收已验证的根地址、客户端、公开模型、显示名及密钥；仅在用户点击时调用。
 * 返回当次导航使用的自定义协议链接，不发网络请求，也不缓存凭据。由协议定义客户端后缀，导入时让用户决定是否启用。
 */
export function ccSwitchImportLink(input: {
  root: string;
  client: CcSwitchClient;
  model: string;
  alias: string;
  secret: string;
}): string {
  const { root, client, model, alias, secret } = input;
  const provider = {
    resource: "provider",
    app: client.app,
    name: alias ? `XHub · ${alias}` : "XHub",
    endpoint: root + client.suffix,
    apiKey: secret,
    apiFormat: client.format,
    model,
  };
  const params = new URLSearchParams(provider);
  if (client.app === "claude") {
    // 该密钥可能只允许这一个公开模型，Claude Code 的档位别名也应解析到用户选择的模型。
    params.set("haikuModel", model);
    params.set("sonnetModel", model);
    params.set("opusModel", model);
  }
  return "ccswitch://v1/import?" + params.toString();
}
