package models

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation/pricing"
	"github.com/sunqirui1987/xhub/internal/util"
)

const pricePolicyNS = "deployment_price_policy"
const priceHistoryNS = "deployment_price_history"
const priceReferenceNS = "deployment_price_reference"

// deploymentPricePolicy 保存单个部署的显式调价授权及最近结果；Guard 绑定实际价格与路由，编辑后须重新确认。
// 凭据不进入策略、审计或浏览器；默认 Mode=manual，不存在记录也不得自动启用。
type deploymentPricePolicy struct {
	Mode            string `json:"mode"`
	Guard           string `json:"guard,omitempty"`
	AuthorizedBy    string `json:"authorized_by,omitempty"`
	ActorKind       string `json:"actor_kind,omitempty"`
	UpdatedAt       string `json:"updated_at,omitempty"`
	LastRun         string `json:"last_run,omitempty"`
	State           string `json:"state,omitempty"`
	ReferenceStatus string `json:"reference_status"`
}

// priceReferenceCheck 是本地管理员/参考规则校验器记录的核验状态，不读取上游提供的断言。
// 冲突绑定计价模型；来源下一次更新不能清除此记录，解除需新的本地核验。
type priceReferenceCheck struct {
	// Revision 是当前完整存储证据的 CAS 摘要，仅 API 响应填充，不存入证据本体。
	Revision         string                    `json:"revision,omitempty"`
	Origin           string                    `json:"origin,omitempty"`
	ReviewExpiresAt  string                    `json:"review_expires_at,omitempty"`
	Comparison       *pricing.TariffComparison `json:"comparison,omitempty"`
	Base             string                    `json:"base_model"`
	Status           string                    `json:"status"`
	Provider         string                    `json:"provider,omitempty"`
	ModelVersion     string                    `json:"model_version,omitempty"`
	EffectiveFrom    string                    `json:"effective_from,omitempty"`
	EffectiveTo      string                    `json:"effective_to,omitempty"`
	Source           string                    `json:"source_url,omitempty"`
	CheckedAt        string                    `json:"checked_at,omitempty"`
	ReferenceHash    string                    `json:"reference_hash,omitempty"`
	CatalogRevision  string                    `json:"catalog_revision,omitempty"`
	PricingRulesHash string                    `json:"pricing_rules_hash,omitempty"`
	Reasons          []string                  `json:"reasons,omitempty"`
}

// priceReferenceRevision 为核验决策生成独立乐观版本；raw是本次读取的完整持久化JSON，空记录也有非空摘要。
// 纳秒时间和全部证据参与摘要，重复审核不能复用旧授权；只读函数由读记录和CAS使用，无数据库副作用。
func priceReferenceRevision(raw string) string {
	if raw == "" {
		return priceVersion("no_reference_record")
	}
	return priceVersion(raw)
}

// priceBindingVersion 对部署身份、路由与当前价生成不含凭据的指纹；用于自动调价授权校验。
// 参数为当前部署，返回稳定摘要；市场新报价不参与，普通说明编辑不影响授权。
func priceBindingVersion(dep config.ModelEntry) string {
	values := []any{dep.ModelName, dep.ModelInfo["base_model"], dep.ModelInfo["pricing_source"],
		dep.ParamString("model", ""), dep.ParamString("api_base", ""), dep.ParamString("custom_llm_provider", ""), dep.ParamString("litellm_credential_name", ""),
		dep.ModelInfo["transport"], dep.ModelInfo["endpoint_types"], effectiveRates(dep), dep.LiteLLMParams["market_price_tiers"], dep.LiteLLMParams["pricing_rules_v2"]}
	// 执行快照首次是 Go 结构体，落库后是 JSON map；统一字段顺序，避免同步自己刚写的价格触发授权失效。
	raw, _ := json.Marshal(values)
	var canonical any
	_ = json.Unmarshal(raw, &canonical)
	return priceVersion(canonical)
}

// readPricePolicy 读取指定部署授权；无记录返回人工模式，坏记录/数据库错误向调用方传播。
// 管理预览及同步事务调用，db 可以是连接或当前事务，无写入副作用。
func readPricePolicy(ctx context.Context, db catalogReader, id string) (deploymentPricePolicy, error) {
	p := deploymentPricePolicy{Mode: "manual", ReferenceStatus: "unverified"}
	var raw string
	err := db.QueryRowContext(ctx, `SELECT value_json FROM proxy_config WHERE namespace=$1 AND key=$2`, pricePolicyNS, id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return p, nil
	}
	if err != nil {
		return p, err
	}
	if err = json.Unmarshal([]byte(raw), &p); err != nil {
		return p, err
	}
	if p.Mode != "manual" && p.Mode != "auto_modelink" {
		return p, errors.New("invalid price policy")
	}
	if p.ReferenceStatus == "" {
		p.ReferenceStatus = "unverified"
	}
	return p, nil
}

// readPriceReference 查询本地核验阻断；无记录即未核验，不能将 Modelink 来源自行当作已通过官网核验。
// 参数为部署及读取器，返回状态/错误；记录与基准模型不同视为未核验，旧授权仍由 Guard 另行拦截。
func readPriceReference(ctx context.Context, db catalogReader, id, base string) (string, error) {
	check, err := readPriceReferenceCheck(ctx, db, id, base)
	return check.Status, err
}

// readPriceReferenceCheck 返回部署的本地参考证据；无记录/不同基准为未核验，冲突保留不随市场变化消失。
// 同次读取派生CAS修订，未核验状态仍保留来源；当前候选必须重新计算，不能沿用旧verified授权新价格。
func readPriceReferenceCheck(ctx context.Context, db catalogReader, id, base string) (priceReferenceCheck, error) {
	empty := priceReferenceCheck{Base: base, Status: "unverified", Revision: priceReferenceRevision("")}
	var raw string
	err := db.QueryRowContext(ctx, `SELECT value_json FROM proxy_config WHERE namespace=$1 AND key=$2`, priceReferenceNS, id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return empty, nil
	}
	if err != nil {
		return empty, err
	}
	var check priceReferenceCheck
	if err = json.Unmarshal([]byte(raw), &check); err != nil {
		return empty, err
	}
	empty.Revision = priceReferenceRevision(raw)
	check.Revision = empty.Revision
	if check.Base != base {
		return empty, nil
	}
	if check.Status != "conflict" {
		check.Status = "unverified"
	}
	return check, nil
}

// readPriceDeployment 在当前事务中锁定部署并还原配置；不存在返回 sql.ErrNoRows，其余错误原样返回。
// 调价及策略变更复用，补齐只供后端判断的 id/db_model，不向审计写入整个配置。
func readPriceDeployment(ctx context.Context, tx *sql.Tx, id string) (config.ModelEntry, error) {
	var dep config.ModelEntry
	var params, info string
	err := tx.QueryRowContext(ctx, `SELECT model_name,litellm_params_json,model_info_json FROM proxy_models WHERE id=$1 FOR UPDATE`, id).Scan(&dep.ModelName, &params, &info)
	if err != nil {
		return dep, err
	}
	if err = json.Unmarshal([]byte(params), &dep.LiteLLMParams); err != nil {
		return dep, err
	}
	if err = json.Unmarshal([]byte(info), &dep.ModelInfo); err != nil {
		return dep, err
	}
	if dep.ModelInfo == nil {
		dep.ModelInfo = map[string]any{}
	}
	dep.ModelInfo["id"], dep.ModelInfo["db_model"] = id, true
	return dep, nil
}

// recordPriceHistory 追加不可覆盖的本地调价证据；调用者负责同一事务写入策略/价格，无独立提交。
// 参数为事件类型、部署、操作者及不含秘密的证据；序列 ID 冲突或写入失败使整个事务回滚。
func recordPriceHistory(ctx context.Context, tx *sql.Tx, action, id, actor, kind string, detail map[string]any) error {
	eventID := util.CallID()
	raw, err := json.Marshal(map[string]any{"id": eventID, "action": action, "deployment_id": id, "actor_id": actor, "actor_kind": kind, "at": time.Now().UTC().Format(time.RFC3339Nano), "detail": detail})
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO proxy_config(namespace,key,value_json) VALUES($1,$2,$3)`, priceHistoryNS, eventID, string(raw))
	return err
}

// SetDeploymentPricePolicy 保存经过版本复核的人工/自动策略；只授予本部署，不立即应用价格。
// 管理路由调用，参数为 Host 和 HTTP 上下文；错误或历史证据写入失败原子回滚，下一次成功同步才生效。
func SetDeploymentPricePolicy(s Host, w http.ResponseWriter, r *http.Request) {
	actor := s.RequireManage(w, r)
	if actor == nil {
		return
	}
	var body struct {
		ID      string `json:"id"`
		Version string `json:"version"`
		Mode    string `json:"mode"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384)).Decode(&body) != nil || body.ID == "" || body.Version == "" || (body.Mode != "manual" && body.Mode != "auto_modelink") {
		util.WriteError(w, 400, "invalid_request", "valid deployment, version and policy required")
		return
	}
	if s.RecordStore() == nil {
		util.WriteError(w, 503, "unavailable", "model store unavailable")
		return
	}
	err := s.RecordStore().MarketTransaction(r.Context(), func(tx *sql.Tx) error {
		dep, err := readPriceDeployment(r.Context(), tx, body.ID)
		if err != nil {
			return err
		}
		doc, err := marketDocument(r.Context(), tx)
		if err != nil {
			return err
		}
		preview := pricePreviewAt(dep, doc, priceReferenceNow(s))
		if preview.Version != body.Version {
			return errPriceConflict
		}
		if body.Mode == "auto_modelink" && preview.Reason != "" {
			return errPriceConflict
		}
		previous, err := readPricePolicy(r.Context(), tx, body.ID)
		if err != nil {
			return err
		}
		check, err := effectivePriceReference(r.Context(), tx, body.ID, preview, doc)
		if err != nil {
			return err
		}
		reference := check.Status
		p := deploymentPricePolicy{Mode: body.Mode, Guard: priceBindingVersion(dep), AuthorizedBy: actor.UserID, ActorKind: string(actor.Kind), UpdatedAt: time.Now().UTC().Format(time.RFC3339Nano), State: "waiting_sync", ReferenceStatus: reference}
		if body.Mode == "manual" {
			p.State = "manual"
		}
		if body.Mode == "auto_modelink" {
			p.State = automaticPriceState(p, dep, preview, reference)
			if p.State == "updated" {
				p.State = "waiting_sync"
			}
		}
		if err = recordPriceHistory(r.Context(), tx, "price_policy_changed", body.ID, actor.UserID, string(actor.Kind), map[string]any{"before": previous.Mode, "after": p.Mode, "base_model": preview.Base}); err != nil {
			return err
		}
		return writeCatalogJSON(r.Context(), tx, pricePolicyNS, body.ID, p)
	})
	if errors.Is(err, errPriceConflict) || errors.Is(err, sql.ErrNoRows) {
		util.WriteError(w, 409, "price_conflict", "deployment or prices changed; refresh comparison")
		return
	}
	if err != nil {
		util.WriteError(w, 500, "internal", "price policy update failed")
		return
	}
	util.WriteJSON(w, 200, map[string]any{"mode": body.Mode})
}

// applyPriceSnapshot 只修改调用者独占的部署副本，采用已验证市场完整费率并移除旧冲突价。
// 手动/自动确认共用；doc/preview 为同一事务快照，调用方负责持久化、审计和内存发布。
func applyPriceSnapshot(dep *config.ModelEntry, preview deploymentPrice, doc catalog.PriceDocument) {
	if dep.LiteLLMParams == nil {
		dep.LiteLLMParams = map[string]any{}
	}
	clearMarketTierSnapshot(dep.LiteLLMParams)
	if len(preview.ProposedTiers) > 0 {
		dep.LiteLLMParams["pricing_rules_v2"] = doc.Models[preview.Base]["pricing_rules_v2"]
		dep.LiteLLMParams["market_price_tiers"] = preview.ProposedTiers
		dep.LiteLLMParams["market_tier_semantics"] = "modelink_open_closed_v1"
		dep.ModelInfo["pricing_source"] = "catalog"
		delete(dep.LiteLLMParams, "rates")
	} else {
		dep.LiteLLMParams["rates"] = preview.Proposed
	}
	for _, field := range rateFields {
		delete(dep.LiteLLMParams, field)
	}
	dep.ModelInfo["market_price_confirmed_at"] = time.Now().UTC().Format(time.RFC3339)
	dep.ModelInfo["market_price_revision"] = priceVersion(preview.Proposed, preview.ProposedTiers)
}

// applyAutomaticPrices 在每次成功市场同步后重读已授权部署及最新价格，不复用抓取前的配置。
// ctx/s/attempt 为同步上下文、宿主及轮次；返回存储错误，价格、策略状态和审计原子提交，成功后才发布内存模型。
func applyAutomaticPrices(ctx context.Context, s Host, attempt string) error {
	changed := map[string]config.ModelEntry{}
	locked := false
	defer func() {
		if locked {
			s.UnlockModels()
		}
	}()
	err := runPriceTransaction(ctx, s, func(tx *sql.Tx) error {
		if !s.TryLockModels() {
			return errModelEditInProgress
		}
		locked = true
		doc, err := marketDocument(ctx, tx)
		if err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, `SELECT key FROM proxy_config WHERE namespace=$1 ORDER BY key`, pricePolicyNS)
		if err != nil {
			return err
		}
		ids := []string{}
		for rows.Next() {
			var id string
			if err = rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		for _, id := range ids {
			policy, err := readPricePolicy(ctx, tx, id)
			if err != nil {
				return err
			}
			if policy.Mode != "auto_modelink" {
				continue
			}
			dep, err := readPriceDeployment(ctx, tx, id)
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			preview := pricePreviewAt(dep, doc, priceReferenceNow(s))
			check, err := effectivePriceReference(ctx, tx, id, preview, doc)
			if err != nil {
				return err
			}
			if err = persistReferenceDecision(ctx, tx, id, "", "system", check); err != nil {
				return err
			}
			reference := check.Status
			policy.LastRun = time.Now().UTC().Format(time.RFC3339Nano)
			policy.ReferenceStatus = reference
			policy.State = automaticPriceState(policy, dep, preview, reference)
			if policy.State == "updated" {
				before := map[string]any{"rates": preview.Current, "tiers": preview.CurrentTiers}
				applyPriceSnapshot(&dep, preview, doc)
				params, err := json.Marshal(dep.LiteLLMParams)
				if err != nil {
					return err
				}
				info, err := json.Marshal(dep.ModelInfo)
				if err != nil {
					return err
				}
				if _, err = tx.ExecContext(ctx, `UPDATE proxy_models SET litellm_params_json=$1,model_info_json=$2,updated_at=$3 WHERE id=$4`, string(params), string(info), policy.LastRun, id); err != nil {
					return err
				}
				detail := map[string]any{"before": before, "after": map[string]any{"rates": preview.Proposed, "tiers": preview.ProposedTiers}, "base_model": preview.Base, "source": doc.Source, "catalog_generated_at": doc.GeneratedAt, "catalog_revision": priceVersion(doc.Models[preview.Base]), "attempt_id": attempt, "authorized_by": policy.AuthorizedBy, "official_reference_status": reference, "official_reference": check}
				if err = recordPriceHistory(ctx, tx, "price_auto_applied", id, "", "system", detail); err != nil {
					return err
				}
				policy.Guard = priceBindingVersion(dep)
				changed[id] = dep
			}
			if err = writeCatalogJSON(ctx, tx, pricePolicyNS, id, policy); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	for i, dep := range *s.ModelTable() {
		if newer, ok := changed[str(dep.ModelInfo["id"])]; ok {
			(*s.ModelTable())[i] = newer
		}
	}
	return nil
}

// automaticPriceState 给出自动调价本轮决定；纯函数保留官方冲突/授权失效等原因，未知状态不猜价。
// 参数为授权、当前部署、市场候选及本地参考状态；返回供同步与界面共用的原因码，无写入副作用。
func automaticPriceState(policy deploymentPricePolicy, dep config.ModelEntry, preview deploymentPrice, reference string) string {
	if reference == "conflict" {
		return "official_conflict"
	}
	if policy.Guard != priceBindingVersion(dep) {
		return "deployment_changed"
	}
	if preview.Reason != "" {
		return preview.Reason
	}
	if reference == "expired" {
		return "official_expired"
	}
	if reference != "verified" {
		return "official_unknown"
	}
	if !preview.Changed {
		return "unchanged"
	}
	return "updated"
}

// DeploymentPriceHistory 返回某部署最近 100 条不可变策略/价格证据，仅平台管理者可读。
// 请求须含 deployment_id，响应不含供应商凭据；读取错误返回 500，不伪装成空历史。
func DeploymentPriceHistory(s Host, w http.ResponseWriter, r *http.Request) {
	if s.RequireManage(w, r) == nil {
		return
	}
	id := r.URL.Query().Get("deployment_id")
	if id == "" {
		util.WriteError(w, 400, "invalid_request", "deployment_id required")
		return
	}
	if s.RecordStore() == nil {
		util.WriteError(w, 503, "unavailable", "model store unavailable")
		return
	}
	rows, err := s.RecordStore().DB.QueryContext(r.Context(), `SELECT value_json FROM proxy_config WHERE namespace=$1 AND value_json::jsonb->>'deployment_id'=$2 ORDER BY value_json::jsonb->>'at' DESC LIMIT 100`, priceHistoryNS, id)
	if err != nil {
		util.WriteError(w, 500, "internal", "price history unavailable")
		return
	}
	defer rows.Close()
	items := []json.RawMessage{}
	for rows.Next() {
		var raw string
		if err = rows.Scan(&raw); err != nil {
			break
		}
		items = append(items, json.RawMessage(raw))
	}
	if err == nil {
		err = rows.Err()
	}
	if err != nil {
		util.WriteError(w, 500, "internal", "price history unavailable")
		return
	}
	util.WriteJSON(w, 200, map[string]any{"items": items})
}

// SetDeploymentPriceReference 记录管理员提供的官方差异核验/解除说明，不冒充自动官网认证。
// 请求必须绑定部署预览和证据修订，锁内CAS拒绝并发旧解除；conflict阻断自动调价，cleared仅回未核验，审计同事务。
func SetDeploymentPriceReference(s Host, w http.ResponseWriter, r *http.Request) {
	actor := s.RequireManage(w, r)
	if actor == nil {
		return
	}
	var body struct {
		ID               string `json:"id"`
		ReferenceVersion string `json:"reference_version"`
		Version          string `json:"version"`
		Status           string `json:"status"`
		Source           string `json:"source_url"`
		Note             string `json:"note"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body) != nil || body.ID == "" || body.Version == "" || body.ReferenceVersion == "" || (body.Status != "conflict" && body.Status != "cleared") || len(body.Note) == 0 || len(body.Note) > 2000 || !validReferenceURL(body.Source) {
		util.WriteError(w, 400, "invalid_request", "deployment, version, reference version, reference URL and review note required")
		return
	}
	if s.RecordStore() == nil {
		util.WriteError(w, 503, "unavailable", "model store unavailable")
		return
	}
	err := s.RecordStore().MarketTransaction(r.Context(), func(tx *sql.Tx) error {
		dep, err := readPriceDeployment(r.Context(), tx, body.ID)
		if err != nil {
			return err
		}
		doc, err := marketDocument(r.Context(), tx)
		if err != nil {
			return err
		}
		preview := pricePreviewAt(dep, doc, priceReferenceNow(s))
		if preview.Version != body.Version {
			return errPriceConflict
		}
		previous, err := readPriceReferenceCheck(r.Context(), tx, body.ID, preview.Base)
		if err != nil {
			return err
		}
		if previous.Revision != body.ReferenceVersion {
			return errPriceConflict
		}
		check := priceReferenceCheck{Origin: "manual", Base: preview.Base, Status: body.Status, Source: body.Source, Reasons: []string{body.Note}, CheckedAt: time.Now().UTC().Format(time.RFC3339Nano), CatalogRevision: priceVersion(doc.Models[preview.Base]), PricingRulesHash: priceVersion(doc.Models[preview.Base]["pricing_rules_v2"]), ReferenceHash: priceVersion(body.Source, body.Note, body.Status)}
		if err = recordPriceHistory(r.Context(), tx, "price_reference_review", body.ID, actor.UserID, string(actor.Kind), map[string]any{"reference": check}); err != nil {
			return err
		}
		return writeCatalogJSON(r.Context(), tx, priceReferenceNS, body.ID, check)
	})
	if errors.Is(err, errPriceConflict) || errors.Is(err, sql.ErrNoRows) {
		util.WriteError(w, 409, "price_conflict", "deployment or prices changed; refresh comparison")
		return
	}
	if err != nil {
		util.WriteError(w, 500, "internal", "price reference update failed")
		return
	}
	util.WriteJSON(w, 200, map[string]any{"status": body.Status})
}

// validReferenceURL 校验人工核验依据是否为无用户信息的 HTTPS 页面；不请求外部地址。
// 参数为用户提供的地址，返回是否可存入核验记录；拒绝空主机、空白和嵌入登录凭据。
func validReferenceURL(source string) bool {
	parsed, err := url.Parse(source)
	return err == nil && parsed.Scheme == "https" && parsed.Hostname() != "" && parsed.User == nil && !strings.ContainsAny(source, " \t\r\n")
}
