// Package pricing 以独立、版本化参考说明账单差额；不写入费用，不执行上游表达式或猜测历史价。
package pricing

// Usage 是互斥的计费用量；所有输入桶合计 TotalInput，推理为输出子集，不再次收费。
// 指针区分没有提供推理计数和明确零；状态非 normalized 时不得使用这些桶计价。
type Usage struct {
	OrdinaryInput   int64  `json:"ordinary_input"`
	CacheRead       int64  `json:"cache_read"`
	CacheWrite5m    int64  `json:"cache_write_5m"`
	CacheWrite1h    int64  `json:"cache_write_1h"`
	CacheWrite30m   int64  `json:"cache_write_30m"`
	CacheWrite12h   int64  `json:"cache_write_12h"`
	OutputTotal     int64  `json:"output_total"`
	TotalInput      int64  `json:"total_input"`
	ReasoningTokens *int64 `json:"reasoning_tokens"`
}

// Normalization 返回声明契约、用量及不足原因；原日志仅保存不可逆哈希，避免复制潜在请求/秘密。
type Normalization struct {
	Status       string   `json:"status"`
	Contract     string   `json:"contract"`
	Usage        *Usage   `json:"usage,omitempty"`
	Reasons      []string `json:"reasons"`
	EvidenceHash string   `json:"evidence_hash"`
}

// Reference 记录人工审核过的官方价卡快照；未知生效区间为空，不能由抓取日补造历史有效期。
type Reference struct {
	Status        string   `json:"status"`
	SourceURLs    []string `json:"source_urls"`
	CheckedAt     string   `json:"checked_at"`
	EffectiveFrom string   `json:"effective_from,omitempty"`
	EffectiveTo   string   `json:"effective_to,omitempty"`
	Hash          string   `json:"hash"`
	Historical    bool     `json:"historical"`
}

// Profile 将明确模型版本与费率、阈值及受检条件绑定；没有费率的维度是未支持，不能当免费。
type Profile struct {
	MaxInputTokens       int64             `json:"max_input_tokens,omitempty"`
	LongOutputMultiplier string            `json:"long_output_multiplier,omitempty"`
	MaxContextTokens     int64             `json:"max_context_tokens,omitempty"`
	MaxOutputTokens      int64             `json:"max_output_tokens,omitempty"`
	ID                   string            `json:"id"`
	Provider             string            `json:"provider"`
	ModelVersion         string            `json:"model_version"`
	Currency             string            `json:"currency"`
	Unit                 string            `json:"unit"`
	Rates                map[string]string `json:"rates"`
	Reference            Reference         `json:"reference"`
	ThresholdExclusive   int64             `json:"threshold_exclusive,omitempty"`
	LongMultiplier       string            `json:"long_multiplier,omitempty"`
	TimePolicy           string            `json:"time_policy,omitempty"`
	RequiredContext      []string          `json:"required_context"`
	Unsupported          []string          `json:"unsupported_dimensions"`
}

// Context 是账单当时的执行条件；空字段表示未知，不能拿请求意图冒充实际等级。
// Holiday 必须同时提供可追溯日历依据；该证据为管理员提供，系统不宣称已独立取得官方日历。
type Context struct {
	BillingAt        string `json:"billing_at,omitempty"`
	ServiceTier      string `json:"service_tier,omitempty"`
	Region           string `json:"region,omitempty"`
	Channel          string `json:"channel,omitempty"`
	ContextBand      string `json:"context_band,omitempty"`
	Holiday          *bool  `json:"is_chinese_public_holiday,omitempty"`
	CalendarEvidence string `json:"calendar_evidence,omitempty"`
}

// Component 保留官方快照下每个实际非零桶的数量、美元单价和精确分项金额。
type Component struct {
	Dimension     string `json:"dimension"`
	Quantity      int64  `json:"quantity"`
	USDPerMillion string `json:"usd_per_million"`
	AmountUSD     string `json:"amount_usd"`
}

// Estimate 是价卡试算；reference_only 不证明当次执行条件/历史价已经全面核验。
// unknown 不给金额；模型缺失、未支持的非零维度、时区/日历缺失分别保留原因。
type Estimate struct {
	Status       string      `json:"status"`
	ProfileID    string      `json:"profile_id,omitempty"`
	Reference    *Reference  `json:"reference,omitempty"`
	ReferenceUSD string      `json:"reference_usd,omitempty"`
	Components   []Component `json:"components"`
	Reasons      []string    `json:"reasons"`
}

// Input 由管理接口或对账关联器传入，只读原日志、显式网关契约及当时执行条件。
// ObservedUSD 必须是已明确换算后的供应商用户费用，不能混入账号成本或未知quota单位。
type Input struct {
	Platform      string         `json:"platform"`
	UsageContract string         `json:"usage_contract"`
	Model         string         `json:"model"`
	Record        map[string]any `json:"record"`
	Context       Context        `json:"context"`
	ObservedUSD   string         `json:"observed_usd,omitempty"`
	BaseUSD       string         `json:"base_usd,omitempty"`
}

// Difference 仅把有独立金额依据的差额列出；unexplained 保留未知原因，不擅自归因倍率或舍入。
type Difference struct {
	Kind      string `json:"kind"`
	AmountUSD string `json:"amount_usd"`
}

// Analysis 是供页面、导出及历史批次保存的完整参考结果，不改变原有匹配状态或记账金额。
type Analysis struct {
	Snapshot      *SnapshotAudit `json:"xhub_snapshot,omitempty"`
	Version       string         `json:"version"`
	Normalization Normalization  `json:"normalization"`
	Estimate      Estimate       `json:"estimate"`
	ObservedUSD   string         `json:"observed_usd,omitempty"`
	BaseUSD       string         `json:"base_usd,omitempty"`
	DifferenceUSD string         `json:"difference_usd,omitempty"`
	Differences   []Difference   `json:"differences"`
}

// ContractCapability 对外说明受检网关版本和必需字段；只有明确选择该契约才允许填补其定义的省略零值。
type ContractCapability struct {
	ID             string   `json:"id"`
	Platform       string   `json:"platform"`
	Revision       string   `json:"revision"`
	RequiredFields []string `json:"required_fields"`
	Limitations    []string `json:"limitations"`
}

// SnapshotAudit 对照XHub实际已收费的数量和单价；BilledUsage是账单计算量，不能冒充独立上游计量。
// 同一官方参考分别重算供应商用量和XHub计费量，差额分解明确保留两侧剩余差额。
type SnapshotAudit struct {
	Status                  string            `json:"status"`
	Reasons                 []string          `json:"reasons"`
	BilledUsage             *Usage            `json:"billed_usage,omitempty"`
	Estimate                Estimate          `json:"estimate"`
	RecomputedUSD           string            `json:"recomputed_usd,omitempty"`
	XHubAmountUSD           string            `json:"xhub_amount_usd,omitempty"`
	ArithmeticDifferenceUSD string            `json:"arithmetic_difference_usd,omitempty"`
	RateDifferences         []RateDifference  `json:"rate_differences"`
	UsageDifferences        []UsageDifference `json:"usage_differences"`
	DifferenceComponents    []Difference      `json:"difference_components"`
}

// RateDifference 保留每个已计费维度的快照实际价与该参考快照适用价；单位均USD/百万Token。
type RateDifference struct {
	Dimension     string `json:"dimension"`
	BilledRate    string `json:"billed_rate"`
	ReferenceRate string `json:"reference_rate,omitempty"`
	Difference    string `json:"difference,omitempty"`
}

// UsageDifference 区分供应商原始规范用量与XHub实际计费量；差值不代表哪侧计量错误。
type UsageDifference struct {
	Dimension  string `json:"dimension"`
	Supplier   int64  `json:"supplier"`
	XHubBilled int64  `json:"xhub_billed"`
	Difference int64  `json:"difference"`
}
