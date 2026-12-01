package gateway

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation/pricing"
	"github.com/sunqirui1987/xhub/internal/util"
)

// mountReconciliationPricing 在独立对账下挂载只读规则/能力和参考试算API；不修改目录、部署或账单。
// 参数为服务及当前路由注册器，平台管理员鉴权由统一handler执行；新路由属于reconciliation模块。
func mountReconciliationPricing(s *Server, reg util.Registrar) {
	for _, path := range []string{"GET /reconciliation/pricing/profiles", "GET /reconciliation/pricing/capabilities", "GET /reconciliation/pricing/coverage", "POST /reconciliation/pricing/analyze"} {
		reg.Handle(path, s.reconciliationPricingHTTP)
	}
}

// reconciliationPricingHTTP 返回公开参考快照或有界账单试算；未知语义返回可观察unknown，不伪装HTTP错误或成功核验。
// 身份/结构错误分别403/400，记录内容不回显；不调用外网或执行供应商表达式，保证只读。
func (s *Server) reconciliationPricingHTTP(w http.ResponseWriter, r *http.Request) {
	if s.requireManage(w, r) == nil {
		return
	}
	switch r.URL.Path {
	case "/reconciliation/pricing/profiles":
		util.WriteJSON(w, 200, map[string]any{"version": pricing.Version, "data": pricing.Profiles()})
	case "/reconciliation/pricing/capabilities":
		util.WriteJSON(w, 200, map[string]any{"version": pricing.Version, "contracts": pricing.Capabilities(), "limitations": []string{"reference_snapshots_not_historical_invoices", "no_automatic_official_fetch", "no_arbitrary_expression_execution", "text_token_scope", "unknown_conditions_remain_unknown"}})
	case "/reconciliation/pricing/coverage":
		rows := []pricing.DeploymentIdentity{}
		for _, m := range s.Models() {
			if m.ModelName == "" || m.ModelInfo["role"] == "provider" {
				continue
			}
			id, _ := m.ModelInfo["id"].(string)
			if id == "" {
				id = m.ModelName
			}
			base, _ := m.ModelInfo["base_model"].(string)
			source, _ := m.ModelInfo["pricing_source"].(string)
			rows = append(rows, pricing.DeploymentIdentity{ID: id, Name: m.ModelName, UpstreamModel: m.ParamString("model", ""), PricingModel: base, PricingSource: source, Supplier: m.ParamString("litellm_credential_name", ""), Disabled: m.Disabled()})
		}
		util.WriteJSON(w, 200, map[string]any{"version": pricing.Version, "data": pricing.Coverage(rows)})
	default:
		var input pricing.Input
		d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10))
		d.UseNumber()
		d.DisallowUnknownFields()
		err := d.Decode(&input)
		var trailing any
		if err != nil || d.Decode(&trailing) != io.EOF || input.Model == "" || input.Record == nil || !pricing.ValidContract(input.Platform, input.UsageContract) || (input.Platform != "newapi" && input.Platform != "sub2api") {
			util.WriteError(w, 400, "reconciliation_invalid", "reconciliation_invalid")
			return
		}
		util.WriteJSON(w, 200, pricing.Analyze(input))
	}
}
