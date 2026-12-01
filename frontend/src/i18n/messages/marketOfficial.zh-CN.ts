export const official = {
  expiredHelpTitle: "需更新参考价卡后才能恢复自动跟价",
  expiredRecovery:
    "本版本的官网参考内置于 XHub，暂不支持单独导入或在线更新。请联系维护者提供含重新核验价卡的 XHub 版本，升级后刷新价格对比并重新核验参考。反复核验或刷新 Modelink 都不会延长过期资料的日期。",
  expiredManual:
    "新参考版本提供前，可保留当前计费价格，或人工核对供应商报价后明确确认更新。人工调价不代表已经通过官网核验。",

  recordedReview: "已记录的人工核验",
  recordedSource: "人工核验来源",
  checkResult: "参考核验完成：{status}",

  clear: "解除人工冲突",
  clearTitle: "解除 {name} 的人工冲突",
  clearHelp:
    "请填写核对后的解除理由。这只移除人工锁定并返回未核验，不修改价格；需再次核验官网参考后，自动跟价才能恢复。",
  clearReason: "解除理由",
  clearConfirm: "确认解除",
  clearFailed: "解除未保存，其他核验者可能已更新证据。理由已保留，请刷新并核对最新参考后重试。",
  awaitingRecheck: "人工冲突已解除，官网参考仍未核验。请重新核验后再恢复自动跟价。",

  status: {
    verified: "与已核验快照一致",
    conflict: "发现价格差异",
    expired: "参考快照已过期",
    unknown: "依据不足",
  },
  candidateStatus: "Modelink 与官网参考：{status}",
  currentStatus: "部署现价与官网参考：{status}",
  stickyConflict: "已记录的冲突会暂停自动跟价。请核对来源后显式重新核验；人工锁定的冲突还需人工解除。",
  boundary: "仅比较第一方全球标准文本价格，不代表已核验区域、批量、优先级、工具及多模态计费。",
  details: "官网参考与逐项差价",
  model: "上游精确型号：{model}",
  checked: "来源核验日期：{date}",
  expires: "核验有效期至：{date}",
  expiryBoundary: "7 天核验有效期不等于供应商价格的生效区间。重新核验按钮不会延长过期资料的日期。",
  unknown: "未知",
  source: "官网来源 {index}",
  missing: "缺少计费维度：{dimensions}",
  table: {
    current: "部署现价与参考价 · 美元 / 百万 Token",
    candidate: "Modelink 与参考价 · 美元 / 百万 Token",
  },
  columns: {
    dimension: "计费维度",
    range: "总输入范围",
    quoted: "报价",
    reference: "参考价",
    difference: "差价",
  },
  check: "重新核验官网参考",
  failed: "参考核验失败。请刷新对比后重试，原计费价格已保留。",
  manualWarning:
    "当前 Modelink 价格尚未确认与有效官网参考一致。继续确认仍会采用下方供应商报价，且不会解除已记录的参考冲突，请先核对差异及双方约定。",
  reasons: {
    official_reference_unverified: "来源核验缺失或无效。",
    official_reference_expired: "来源快照的核验有效期已过。",
    historical_model_reference: "历史型号快照不能用于当前自动跟价。",
    reference_not_effective: "官网价格的生效区间未覆盖当前时间。",
    official_time_policy_unverified: "分时或节假日价格尚未完整核验。",
    official_rule_scope_unknown: "官网规则范围不完整。",
    official_range_incomplete: "输入分档存在重叠，或未覆盖官方模型容量。",
    official_output_range_unverified: "输出条件未覆盖官方模型容量。",
    official_rate_dimension_unknown: "价格包含无法核实的单位、时段或缓存语义。",
    official_dimensions_missing: "缺少部分官网计费维度。",
    official_rate_difference: "至少一项价格与已核验来源不同。",
    official_model_identity_unknown: "未登记此上游精确型号的官网参考。",
    candidate_price_unavailable: "候选市场价格不可用于自动跟价。",
  },
};
