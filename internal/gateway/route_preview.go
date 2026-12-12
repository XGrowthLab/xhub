package gateway

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/authz"
	dprouting "github.com/sunqirui1987/xhub/internal/dataplane/routing"
	"github.com/sunqirui1987/xhub/internal/gateway/models"
	"github.com/sunqirui1987/xhub/internal/gateway/templateauth"
	"github.com/sunqirui1987/xhub/internal/iam"
	llmdialogue "github.com/sunqirui1987/xhub/internal/llm/dialogue"
	providercapability "github.com/sunqirui1987/xhub/internal/provider/capability"
	providercontract "github.com/sunqirui1987/xhub/internal/provider/contract"
	providerdeployment "github.com/sunqirui1987/xhub/internal/provider/deployment"
	"github.com/sunqirui1987/xhub/internal/router"
	"github.com/sunqirui1987/xhub/internal/util"
)

// previewDeployment 是预览的安全投影，只包含声明与路由事实，不序列化连接凭据或内部地址。
type previewDeployment struct {
	DeploymentID     string   `json:"deployment_id"`
	Connection       string   `json:"connection"`
	Supplier         string   `json:"supplier"`
	Model            string   `json:"upstream_model"`
	Transport        string   `json:"transport"`
	Protocol         string   `json:"protocol"`
	Reason           string   `json:"excluded_reason,omitempty"`
	CooldownBypassed bool     `json:"cooldown_bypassed,omitempty"`
	Weight           *float64 `json:"weight,omitempty"`
	Share            *float64 `json:"target_share,omitempty"`
}

// previewKeyIdentity 仅供只读路由预览使用。登录用户 actor 传入密钥 ID，不接收明文，不能替代真实鉴权。
// 先判断调用人能否查看及绑定该密钥，再核验实际所有者和密钥状态；失败写 HTTP 响应且返回 nil。
// 返回的局部主体不写入会话、请求上下文或缓存，不带哈希，不产生密钥使用记录。
func (s *Server) previewKeyIdentity(w http.ResponseWriter, r *http.Request, actor *auth.Principal, id string) *auth.Principal {
	if actor.Kind != authz.KindSession {
		util.WriteTypedError(w, r.URL.Path, 403, "forbidden", "a user session is required")
		return nil
	}
	if s.IAM == nil {
		util.WriteTypedError(w, r.URL.Path, 503, "unavailable", "identity store unavailable")
		return nil
	}
	obj := authz.Object{Type: authz.ObjectKey, ID: id}
	for _, action := range []authz.Action{authz.ActionKeyRead, authz.ActionRouteTemplateSelect} {
		if s.WriteAuthz(w, r, s.Authorize(r, actor, action, obj)) {
			return nil
		}
	}
	key, err := s.IAM.GetKey(r.Context(), id)
	if err != nil && !errors.Is(err, iam.ErrNotFound) {
		util.WriteTypedError(w, r.URL.Path, 503, "unavailable", "key unavailable")
		return nil
	}
	if key == nil || key.UserID == nil || *key.UserID == "" || key.OwnerType != iam.OwnerPersonal {
		util.WriteTypedError(w, r.URL.Path, 404, "not_found", "key not found")
		return nil
	}
	// AllowedModelsForKey 仅需这三个 ID 即可实时求交集，预览主体不保留原记录中的令牌哈希或前缀。
	scope := &iam.Key{ID: key.ID, UserID: key.UserID, ProjectID: key.ProjectID}
	p := &auth.Principal{Kind: authz.KindKey, KeyID: key.ID, Key: scope, TeamID: key.TeamID, OwnerType: key.OwnerType, UserID: *key.UserID}
	if key.ProjectID != nil {
		p.ProjectID = *key.ProjectID
	}
	if s.WriteAuthz(w, r, s.checkKey(r.Context(), p)) {
		return nil
	}
	return p
}

// routePreview 校验可见模板或授权草稿并预览候选，不请求上游、不扣额度、不修改轮询状态。
// 参数 w、r：HTTP 响应及包含模型、接口及可选请求样例的请求；key_id 仅预览实际生效的绑定，不得混入草稿。
// 返回规则来源、策略、首次出站资格和调用方有权看到的回退。无效输入返回 400，不可见模板按统一授权规则拒绝。
// 调用：路由模板及部署页面；草稿的权限与对应模板写入权限相同。
func (s *Server) routePreview(w http.ResponseWriter, r *http.Request) {
	p := s.RequireUser(w, r)
	if p == nil {
		return
	}
	var input struct {
		KeyID      *string        `json:"key_id"`
		Model      string         `json:"model_name"`
		Endpoint   string         `json:"endpoint_id"`
		TemplateID string         `json:"template_id"`
		OrgID      string         `json:"organization_id"`
		TeamID     string         `json:"team_id"`
		Body       map[string]any `json:"body"`
		Request    map[string]any `json:"request"`
	}
	decoder := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	if err := decoder.Decode(&input); err != nil || strings.TrimSpace(input.Model) == "" || !providercapability.KnownEndpoint(input.Endpoint) {
		util.WriteTypedError(w, r.URL.Path, 400, "invalid_request", "model_name and registered endpoint_id are required")
		return
	}
	var trailing any
	if decoder.Decode(&trailing) != io.EOF {
		util.WriteTypedError(w, r.URL.Path, 400, "invalid_request", "exactly one JSON object is required")
		return
	}
	if input.KeyID != nil {
		// 目标密钥只能查看实际生效的路由，禁止把管理员可见模板或未保存草稿带入另一个身份。
		if strings.TrimSpace(*input.KeyID) == "" || strings.HasPrefix(strings.TrimSpace(*input.KeyID), "sk-") || input.TemplateID != "" || input.Body != nil || input.TeamID != "" || input.OrgID != "" {
			util.WriteTypedError(w, r.URL.Path, 400, "invalid_request", "key preview requires a key ID without a draft or template override")
			return
		}
		p = s.previewKeyIdentity(w, r, p, *input.KeyID)
		if p == nil {
			return
		}
	}
	// 补齐可信归属后再检查可见性，不调用会消耗窗口计数的推理额度检查。
	if err := s.resolvePreviewIdentity(r.Context(), p); err != nil {
		util.WriteTypedError(w, r.URL.Path, 503, "unavailable", "template binding unavailable")
		return
	}
	if !models.AllowsModel(s, r.Context(), p, p.TeamID, input.Model) {
		util.WriteTypedError(w, r.URL.Path, 403, "forbidden", "model is not allowed")
		return
	}
	settings := router.BuiltinSettings()
	object := authz.Object{Type: authz.ObjectRouteTemplate, OrgID: input.OrgID, TeamID: input.TeamID}
	if input.TemplateID != "" {
		if s.IAM == nil {
			util.WriteTypedError(w, r.URL.Path, 503, "unavailable", "identity store unavailable")
			return
		}
		if s.WriteAuthz(w, r, templateauth.Selection(s, r, p, input.TemplateID)) {
			return
		}
		row, err := s.IAM.GetRouteTemplate(r.Context(), input.TemplateID)
		if err != nil || row == nil {
			util.WriteTypedError(w, r.URL.Path, 503, "unavailable", "template unavailable")
			return
		}
		object.ID = row.ID
		if row.OrganizationID != nil {
			object.OrgID = *row.OrganizationID
		} else {
			object.OrgID = ""
		}
		if row.TeamID != nil {
			object.TeamID = *row.TeamID
		} else {
			object.TeamID = ""
		}
		settings = router.RouteSettings{Settings: row.Settings(), TemplateID: row.ID, TemplateName: row.Name, Source: "selected"}
	} else if id := p.RouteTemplateID; id != "" {
		// 复用最窄绑定；指定模板被删除时与推理一致，回到平台默认，不猜测父级。
		row, err := s.IAM.GetRouteTemplate(r.Context(), id)
		if err != nil {
			util.WriteTypedError(w, r.URL.Path, 503, "unavailable", "template unavailable")
			return
		}
		if row != nil {
			// 密钥只能预览可信归属链选出的自身推理配置；不因此获得读取任意模板的管理权限。
			// 显式 template_id 仍走上方的模板可见性校验，草稿仍要求写权限。
			var permission error
			if p.Kind == authz.KindKey {
				permission = s.Authorize(r, p, authz.ActionInfer, authz.Object{Type: authz.ObjectModel, ID: input.Model})
			} else {
				permission = templateauth.Selection(s, r, p, id)
			}
			if s.WriteAuthz(w, r, permission) {
				return
			}
			settings = router.RouteSettings{Settings: row.Settings(), TemplateID: row.ID, TemplateName: row.Name, Source: p.RouteTemplateSource}
		}
	}
	if input.Body != nil {
		if s.WriteAuthz(w, r, s.Authorize(r, p, authz.ActionRouteTemplateWrite, object)) {
			return
		}
		if err := router.ValidateRouteTemplateDocument(input.Body); err != nil {
			util.WriteTypedError(w, r.URL.Path, 400, "invalid_request", err.Error())
			return
		}
		settings.Settings = input.Body
		settings.Source = "draft"
	}
	// 预览与数据面从同一编译器读取模型默认、模板组和回退。
	directory := s.Models()
	settings = router.Compile(settings, s.RecordStore(), directory)
	settings = settings.ForModel(input.Model)
	if settings.Err != nil {
		util.WriteTypedError(w, r.URL.Path, 400, "invalid_request", settings.Err.Error())
		return
	}
	if err := router.ValidateStrategy(settings.Strategy()); err != nil {
		util.WriteTypedError(w, r.URL.Path, 400, "invalid_request", err.Error())
		return
	}
	var dialogue *llmdialogue.Dialogue
	disableFallbacks, _ := input.Request["disable_fallbacks"].(bool)
	for _, entry := range providercapability.EndpointTypes() {
		if entry.ID != input.Endpoint {
			continue
		}
		if entry.Kind == providercontract.KindAdapted {
			if input.Request != nil && providercapability.DialogueProtocol(entry.Protocol) {
				d, err := llmdialogue.ParseDialogue(entry.Protocol, input.Request)
				if err != nil {
					util.WriteTypedError(w, r.URL.Path, 400, "unsupported_capability", err.Error())
					return
				}
				dialogue = &d
			}
		} else {
			// 原生非对话和后台任务不跨模型重放，预览同样不能把它们标作会首次走回退的请求。
			background, _ := input.Request["background"].(bool)
			disableFallbacks = disableFallbacks || background || !providercapability.DialogueProtocol(entry.Protocol)
		}
		break
	}
	// 保留暂停部署以解释原因；实际匹配函数会排除它们。
	matched := settings.Candidates(directory, input.Model)
	for _, dep := range directory {
		if dep.ModelName == input.Model && dep.Disabled() {
			matched = append(matched, dep)
		}
	}
	_, decisions := providerdeployment.Candidates(matched, input.Endpoint, dialogue, input.Request)
	// 回退链可访问目录中的其他模型。用同一快照筛选协议能力，并通过真实回退队列检查首次出站资格。
	compatible, _ := providerdeployment.Candidates(directory, input.Endpoint, dialogue, input.Request)
	state := s.RouteState()
	queue := dprouting.NewFallbackQueue(settings, input.Model, disableFallbacks)
	selected, selectedSettings := queue.PreviewInitial(compatible, input.Model, settings, state)
	if selectedSettings.Err != nil {
		util.WriteTypedError(w, r.URL.Path, http.StatusServiceUnavailable, "unavailable", "fallback route unavailable")
		return
	}
	rows := make([]previewDeployment, 0, len(decisions))
	total := 0.0
	weighted := router.IsSplitStrategy(settings.Strategy())
	state.Allocations = settings.Policy.Shares()
	available := map[string]bool{}
	if queue.PoolAlias == input.Model {
		for _, dep := range selected {
			available[router.CooldownID(dep)] = true
		}
	}
	for _, decision := range decisions {
		dep := decision.Deployment
		row := previewDeployment{DeploymentID: router.DeploymentID(dep), Connection: dep.ParamString("litellm_credential_name", ""), Supplier: dep.ParamString("custom_llm_provider", ""), Model: dep.ParamString("model", ""), Transport: providerdeployment.SelectedTransport(dep), Reason: decision.Reason}
		if execution, ok := providerdeployment.Execution(dep); ok {
			row.Protocol = execution.Protocol
		}
		if weighted {
			weight, exists := state.Allocations[router.DeploymentID(dep)]
			if !exists {
				weight = 1
			}
			row.Weight = &weight
			if row.Reason == "" && weight <= 0 {
				row.Reason = "deployment has no allocated traffic"
			}
		}
		if row.Reason == "" && state.Cooldown[router.CooldownID(dep)] {
			if available[router.CooldownID(dep)] {
				row.CooldownBypassed = true
			} else {
				row.Reason = "deployment is cooling down"
			}
		}
		if row.Reason == "" {
			if weighted {
				total += *row.Weight
			} else {
				total++
			}
		}
		rows = append(rows, row)
	}
	if weighted || settings.Strategy() == "random" {
		for i := range rows {
			share := 0.0
			if rows[i].Reason == "" && total > 0 {
				if weighted {
					share = *rows[i].Weight / total
				} else {
					share = 1 / total
				}
			}
			rows[i].Share = &share
		}
	}
	// 回退沿用编译器已合并的类别顺序。可见性按目标模型再筛一遍，避免通过默认链暴露不允许的目标。
	visibleTargets := func(targets []string) []string {
		visible := make([]string, 0, len(targets))
		for _, name := range targets {
			if models.AllowsModel(s, r.Context(), p, p.TeamID, name) {
				visible = append(visible, name)
			}
		}
		return visible
	}
	policy := settings.ModelFallbacks[input.Model]
	fallbackPolicy := router.FallbackPolicy{
		Fallbacks: visibleTargets(policy.Fallbacks), ContextWindow: visibleTargets(policy.ContextWindow),
		ContentPolicy: visibleTargets(policy.ContentPolicy),
	}
	result := map[string]any{
		"model_name": input.Model, "endpoint_id": input.Endpoint, "template_id": settings.TemplateID,
		"source": settings.Source, "rule_source": settings.RuleSource, "routing_strategy": settings.Strategy(),
		"data": rows, "fallback_policy": fallbackPolicy,
	}
	if len(selected) > 0 && queue.PoolAlias != input.Model && models.AllowsModel(s, r.Context(), p, p.TeamID, queue.PoolAlias) {
		result["initial_fallback_model"] = queue.PoolAlias
	}
	util.WriteJSON(w, 200, result)
}
