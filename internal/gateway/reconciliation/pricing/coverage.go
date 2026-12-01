package pricing

import "sort"

// DeploymentIdentity 是管理层显式传入的非秘密部署身份；不含凭据、地址、请求正文或可执行配置。
type DeploymentIdentity struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	UpstreamModel string `json:"upstream_model"`
	PricingModel  string `json:"pricing_model"`
	PricingSource string `json:"pricing_source"`
	Supplier      string `json:"supplier"`
	Disabled      bool   `json:"disabled"`
}

// CoverageRow 说明部署可使用哪些参考维度；reference_available只证明精确型号有价卡，不证明部署价或历史账单正确。
type CoverageRow struct {
	DeploymentIdentity
	Status              string   `json:"status"`
	ProfileID           string   `json:"profile_id,omitempty"`
	SupportedDimensions []string `json:"supported_dimensions"`
	MissingDimensions   []string `json:"missing_dimensions"`
	RequiredContext     []string `json:"required_context"`
	Reasons             []string `json:"reasons"`
}

// Coverage 为每个传入部署保留一行，按实际上游模型精确匹配；模型为空、别名或未知时不使用显示名/手工计价名补猜。
// 管理覆盖API调用；返回稳定排序的只读快照。缺少价卡列全部文本桶，已识别型号另列不支持TTL与必须取得的执行条件。
func Coverage(deployments []DeploymentIdentity) []CoverageRow {
	out := make([]CoverageRow, 0, len(deployments))
	for _, d := range deployments {
		row := CoverageRow{DeploymentIdentity: d, Status: "unknown", SupportedDimensions: []string{}, MissingDimensions: []string{}, RequiredContext: []string{}, Reasons: []string{}}
		p, ok := ProfileForModel(d.UpstreamModel)
		if !ok {
			row.MissingDimensions = append(row.MissingDimensions, dimensions...)
			row.Reasons = []string{"official_model_identity_unknown"}
		} else {
			row.Status = "reference_available"
			row.ProfileID = p.ID
			row.RequiredContext = append(row.RequiredContext, p.RequiredContext...)
			row.Reasons = []string{"deployed_prices_not_verified", "historical_effectivity_unverified"}
			for _, dim := range dimensions {
				if _, supported := p.Rates[dim]; supported {
					row.SupportedDimensions = append(row.SupportedDimensions, dim)
				} else {
					row.MissingDimensions = append(row.MissingDimensions, dim)
				}
			}
		}
		out = append(out, row)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Name == out[j].Name {
			return out[i].ID < out[j].ID
		}
		return out[i].Name < out[j].Name
	})
	return out
}
