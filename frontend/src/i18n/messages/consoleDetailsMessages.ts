/** 控制台调用示例、密钥详情和列表筛选文案；两种语言共用语义键，模型名、协议路径及用户输入不翻译。 */
export const consoleDetailsEn = {
  proxyDestination: "Requests will be sent to {url}",
  viewCode: "View request code",
  codeTitle: "Request example",
  codeDescription: "Uses the selected model, endpoint and current parameters. Set your own API key in the first step.",
  chooseModelForCode: "Select a model and endpoint to view request code.",
  "keyUnavailable": "Key unavailable",
  "keyUnavailableHint": "This key may have been deleted or you may not have access. Choose an available key from your list.",
  "detailsLoadTitle": "Key details unavailable",
  "detailsLoadFailed": "Unable to load key details and pending budget. Retry to get the latest balance before editing.",
  keyFilters: "Filter your keys",
  keyFiltersDescription: "Use the full key ID for an exact match. Search by name in the list search box.",
  columnsTitle: "Visible columns",
};

export const consoleDetailsZhCN: typeof consoleDetailsEn = {
  proxyDestination: "请求将发送到 {url}",
  viewCode: "查看调用代码",
  codeTitle: "调用示例",
  codeDescription: "根据当前模型、接口和参数生成。请在第一步设置你自己的 API Key。",
  chooseModelForCode: "选择模型和接口后，即可查看调用代码。",
  "keyUnavailable": "无法查看此密钥",
  "keyUnavailableHint": "密钥可能已删除，或当前账号无权查看。请从列表中选择可用的密钥。",
  "detailsLoadTitle": "暂时无法加载密钥详情",
  "detailsLoadFailed": "尚未取得最新额度。请重试，加载成功后即可编辑。",
  keyFilters: "筛选我的密钥",
  keyFiltersDescription: "输入完整密钥 ID 精确筛选；按名称查找可使用列表搜索框。",
  columnsTitle: "显示的列",
};
