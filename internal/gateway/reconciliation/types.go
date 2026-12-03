// Package reconciliation 管理独立于推理价格的供应商账单证据；不写入资金或部署价格。
package reconciliation

import (
	"context"
	"encoding/json"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation/pricing"
	"github.com/sunqirui1987/xhub/internal/store"
)

// Source 描述一个账单账号与 XHub 供应商的有效映射；两种授权秘密仅写入，返回时清空。
type Source struct {
	// UsageContract 绑定受检网关日志版本；空或unknown不推断旧账单的用量语义。
	UsageContract  string   `json:"usage_contract"`
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Platform       string   `json:"platform"`
	BaseURL        string   `json:"base_url"`
	AccountID      string   `json:"account_id"`
	UpstreamKeyIDs []string `json:"upstream_key_ids"`
	SupplierIDs    []string `json:"supplier_ids"`
	// SupplierNames 冻结稳定连接 ID 在本次配置生效时对应的账单身份，不接受客户端补造。
	SupplierNames []string `json:"supplier_names"`
	Timezone      string   `json:"timezone"`
	Credential    string   `json:"credential,omitempty"`
	HasCredential bool     `json:"has_credential"`
	// RefreshToken 仅支持 Sub2API，独立加密保存；客户端不能读取已保存的令牌。
	RefreshToken        string `json:"refresh_token,omitempty"`
	HasRefreshToken     bool   `json:"has_refresh_token"`
	AuthorizationStatus string `json:"authorization_status"`
	CreatedAt           string `json:"created_at"`
	UpdatedAt           string `json:"updated_at"`
}

// Capability 是经过验证的采集能力；仅日志能力不等于官方规则或逐尝试财务完整性。
type Capability struct {
	// UpstreamVersion 仅为公开接口自报的版本，不证明制品来源、字段语义或官方计费规则。
	UpstreamVersion string `json:"upstream_version,omitempty"`
	// UpstreamVersionSource 是固定的公开相对路径；版本缺失时省略，绝不包含凭据或查询参数。
	UpstreamVersionSource string   `json:"upstream_version_source,omitempty"`
	Platform              string   `json:"platform"`
	Level                 string   `json:"level"`
	CanSync               bool     `json:"can_sync"`
	CanImport             bool     `json:"can_import"`
	VerifiedAt            string   `json:"verified_at"`
	Limitations           []string `json:"limitations"`
	SampleCount           int      `json:"sample_count"`
}

// RunInput 使用 RFC3339 半开账期或来源时区包含起止日的 YYYY-MM-DD；Records 非 nil 表示导入，金额换算必须有显式来源单位。
type RunInput struct {
	From         string           `json:"from"`
	To           string           `json:"to"`
	Records      []map[string]any `json:"records"`
	QuotaPerUnit string           `json:"quota_per_unit"`
}

// Finding 保留双方仅与账单有关的证据、差额和多项原因；金额字段为十进制字符串，缺失不冒充零。
type Finding struct {
	PricingAnalysis *pricing.Analysis `json:"pricing_analysis,omitempty"`
	ID              string            `json:"id"`
	Status          string            `json:"status"`
	RequestID       string            `json:"request_id"`
	XHubRequestID   string            `json:"xhub_request_id,omitempty"`
	Model           string            `json:"model"`
	SupplierAmount  string            `json:"supplier_amount,omitempty"`
	XHubAmount      string            `json:"xhub_amount,omitempty"`
	Difference      string            `json:"difference,omitempty"`
	Reasons         []string          `json:"reasons"`
	SupplierRecord  map[string]any    `json:"supplier_record,omitempty"`
	XHubRecord      *LocalRecord      `json:"xhub_record,omitempty"`
}

// Totals 区分所有已知来源金额和匹配差额；UnknownAmounts 防止缺金额被解释为零。
type Totals struct {
	// NoncomparableCurrencyRecords 解释差额与两侧总额可能不直接相减：本地USD仍显示，配对外币不进入美元差额。
	NoncomparableCurrencyRecords int    `json:"noncomparable_currency_records,omitempty"`
	XHubUSD                      string `json:"xhub_usd"`
	SupplierUSD                  string `json:"supplier_usd"`
	DifferenceUSD                string `json:"difference_usd"`
	UnknownAmounts               int    `json:"unknown_amounts"`
}

// Run 是不可变核对快照；包含当次来源映射、证据、覆盖限制，不修改原有账单。
type Run struct {
	// collectionStartedAt 仅在本次在线采集到事务发布之间传递；不写入冻结 Run JSON，也不进入证据哈希。
	collectionStartedAt time.Time
	ID                  string    `json:"id"`
	SourceID            string    `json:"source_id"`
	CreatedAt           string    `json:"created_at"`
	From                string    `json:"from"`
	To                  string    `json:"to"`
	Status              string    `json:"status"`
	CollectionComplete  bool      `json:"collection_complete"`
	RecordCount         int       `json:"record_count"`
	MatchedCount        int       `json:"matched_count"`
	Source              Source    `json:"source"`
	Totals              Totals    `json:"totals"`
	Limitations         []string  `json:"limitations"`
	Findings            []Finding `json:"findings,omitempty"`
}

// LocalRecord 只包含授权范围的账单事实；Amount 从数据库 NUMERIC 原文读取，避免浮点转义。
type LocalRecord struct {
	// 以下字段仅来自逐尝试账本；旧账单为空，不能把没有采集能力的历史视为零出站。
	AttemptID        string          `json:"attempt_id,omitempty"`
	AttemptOrdinal   int             `json:"attempt_ordinal,omitempty"`
	AttemptState     string          `json:"attempt_state,omitempty"`
	AttemptFinalized bool            `json:"attempt_finalized,omitempty"`
	StatusCode       int             `json:"status_code,omitempty"`
	Protocol         string          `json:"protocol,omitempty"`
	UsageReported    bool            `json:"usage_reported,omitempty"`
	RawUsage         map[string]any  `json:"raw_usage,omitempty"`
	PriceSource      json.RawMessage `json:"price_source,omitempty"`

	RequestID     string          `json:"request_id"`
	Supplier      string          `json:"supplier"`
	Model         string          `json:"model"`
	Amount        string          `json:"amount"`
	Timestamp     time.Time       `json:"timestamp"`
	UpstreamID    string          `json:"upstream_id"`
	Usage         map[string]any  `json:"usage,omitempty"`
	PriceSnapshot json.RawMessage `json:"price_snapshot,omitempty"`
}

// Store 提供可原子新增的持久化边界；记录类别独立，账单模块不能修改模型及资金表。
type Store = store.KVStore

// LocalReader 从真实记账库按来源连接和账期查询有限记录，超限必须失败而非截断成功。
type LocalReader func(context.Context, Source, time.Time, time.Time) ([]LocalRecord, error)
