# 对账价格参考契约

本包只读对账证据，不修改目录、部署价、上游系统或资金。来源声明、真实计量、当时价表与执行条件不足时，不能把金额相同升级为全面核验通过。

## 管理 API

- `GET /reconciliation/pricing/profiles`：`{version,data:Profile[]}`，返回快照费率、模型精确身份、官方来源、抓取日、摘要、已知生效日/容量及未支持条件。
- `GET /reconciliation/pricing/capabilities`：`{version,contracts,limitations}`。契约为 `newapi_04dfcbb7`、`sub2api_f53641e5`；源码完整 revision 随能力返回。声明契约不是声称所有历史行均来自当前版本。
- `GET /reconciliation/pricing/coverage`：`{version,data:CoverageRow[]}`，保留每个部署（含停用和未知）；仅使用精确上游型号，不用显示名或手工计价名补猜。`reference_available` 不等于已认证部署价，缺项不视为免费。
- `POST /reconciliation/pricing/analyze`：输入 `Input`，返回 `Analysis`；平台管理员权限，有界严格 JSON，未知规则返回 200 + `unknown` 和原因，非法结构返回 400。
- `Source.usage_contract` 保存明确选择。空/`unknown` 是未知，不从模型名默认最新版。`Finding.pricing_analysis` 保存当次分析；价卡 `Version` 与用量解释规则一起组成 `AnalysisVersion`，进入逐笔分析和批次指纹，升级分析不能被旧批次幂等缓存遮住。

```json
{
  "platform": "newapi",
  "usage_contract": "newapi_04dfcbb7",
  "model": "claude-haiku-4-5-20251001",
  "record": {
    "prompt_tokens": 100,
    "completion_tokens": 10,
    "other": {"usage_semantic": "anthropic", "cache_tokens": 20}
  },
  "observed_usd": "0.0003",
  "context": {"service_tier": "standard", "region": "global", "channel": "first_party"}
}
```

## 状态和金额

`normalization.status` 为 `normalized` 或 `unknown`。输入桶互斥：普通输入、缓存读取、写入5m/1h/30m/12h；输出已含reasoning，未提供reasoning数用null。

`estimate.status=reference_only` 表示按指定参考快照试算，`reference_usd` 与 `components` 可核算，但没有完整历史生效区间/真实执行条件的证明。`reference.status=snapshot_verified` 只说明静态参考规则的来源已核对，不是官方全量同步或历史发票认证。`estimate.status=unknown` 不提供金额，保留原因。不要在UI把这两者显示为“费用已全部核验一致”。

`observed_usd` 是调用方明确换算的供应商用户费用；Sub2API `base_usd` 与实扣之差单独保留。未知剩余差额不直接称“舍入”或“倍率错误”。

已关联XHub账单可追加 `xhub_snapshot`：复核AppliedRate实际计费量及单价，保留重算金额/入账算术差额、逐维度价格差和计费量差。它不能证明上游实际计量正确。双方模型及参考都相同时，三项严格相加等于“供应商金额-XHub金额”：

1. 按供应商规范用量试算 − 按XHub已计费量试算。
2. 供应商实际金额 − 供应商参考试算。
3. XHub参考试算 − XHub实际金额。

## 当前支持及边界

- 20个精确模型：Claude Haiku3.5历史价、Haiku4.5/5.5、Sonnet4.6/5/5.5、Opus4.5（固定20251101）/4.6/4.7/4.8/5/5.5、Fable5/5.1/5.2、Mythos5/5.1/5.2；GPT6.2Sol；DeepSeek Flash。未知别名及Haiku3不猜价。
- 14个新增Claude价卡逐项按对应`/docs/en/models/{model}/overview`核验精确ID、输入、输出、缓存5m/1h/读取和容量。Fable/Mythos5.1/5.2读取价是输入的0.025倍，Opus/Sonnet5.5是0.05倍，不统一假定0.1倍。新价卡仍仅标准、全球、官方渠道文本参考。
- Haiku5.5严格总输入>100000；GPT6.2Sol严格>272000，输入/全部缓存×2，输出×1.5，均整笔采用对应档位；全部输入缓存桶参与阈值，已知容量越界拒绝。
- DeepSeek按北京时间工作日9-12/14-18，实际处于候选峰时才要求明确法定假日值及日历依据。未内置声称权威的日历，缺证据返回unknown；非峰时不强求无关日历。
- NewAPI `billing_tokens` 是可能并桶/折倍率的表达式操作数，只保留为证据，不拿它填补原始usage。`newapi_04dfcbb7` 的历史 GPT 和 DeepSeek 日志允许在合法 `other` 中省略 `usage_semantic`，仅对已登记的精确型号沿用对应语义，依据见 `testdata/gateway-fixtures.json` 的 GPT 样例和 3 笔 DeepSeek 观测记录。Claude 旧行缺少语义时不猜测。显式传入 null、布尔、数字、数组或对象属于证据异常，返回 `usage_semantics_unknown`，不提供参考金额。脱敏导出仅保留异常字段为 null。
- 服务等级/地区/云平台/批次/工具/多模态/订阅/税汇率尚未全面支持。出现非零独立模态或已知非standard/global/first-party条件时拒绝直接套标准价。不执行 `expr_b64`。
- 对账页可展开官方价卡、精确型号覆盖、固定网关契约限制；逐笔展示互斥用量、参考费用分项、XHub快照费率/数量差与三项守恒差额。所有未知均有原因，中英文均可读；价格广场同步仍只对接Modelink。

## 证据及维护

`testdata/gateway-fixtures.json` 是独立样例：3条隔离实验的实机NewAPI日志，27条明确标记来源的合成/负向记录。期望金额由独立Decimal脚本及官方资料推导；合成样例不是实机网关通过声明。

价格来源在各Profile列出；GPT272K阈值及922K输入/128K输出上限来自模型页，DeepSeek时区来自中文官网。更新费率或模型版本时必须更新本包 `Version`，仅更新用量解释时必须更新 `AnalysisVersion` 的规则后缀。两种更新都要补充独立样例，不能静默改变旧批次。
