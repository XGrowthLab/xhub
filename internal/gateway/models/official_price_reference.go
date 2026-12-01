package models

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation/pricing"
	"github.com/sunqirui1987/xhub/internal/util"
)

// officialTariff 将已由目录验证器解析的费率转换成独立纯价格契约；每基础单位USD保持原编码精度，不再次除unit_size。
// 输入为同一份部署/候选快照，返回完整输入输出范围；空/未知维度仍交比较器明确拒绝，不擅自丢弃。
func officialTariff(rates []catalog.Rate, tiers []catalog.MarketTier) []pricing.TariffBand {
	// 单价已按基础单位归一化，转换只复制计算字段，不能用展示单位重复除法。
	convert := func(rates []catalog.Rate) []pricing.TariffRate {
		out := make([]pricing.TariffRate, 0, len(rates))
		for _, r := range rates {
			out = append(out, pricing.TariffRate{Measure: r.Measure, Side: r.Side, Variant: r.Variant, SourceKey: r.SourceKey, Window: r.Window, USDPerToken: strconv.FormatFloat(r.USD, 'g', -1, 64), Fallback: r.Fallback})
		}
		return out
	}
	out := []pricing.TariffBand{}
	if len(tiers) > 0 {
		for _, tier := range tiers {
			out = append(out, pricing.TariffBand{InputRange: [2]int64{int64(tier.InputRange[0]), int64(tier.InputRange[1])}, OutputRange: [2]int64{int64(tier.OutputRange[0]), int64(tier.OutputRange[1])}, Rates: convert(tier.Rates)})
		}
	} else if len(rates) > 0 {
		out = append(out, pricing.TariffBand{InputRange: [2]int64{0, -1}, OutputRange: [2]int64{0, -1}, Rates: convert(rates)})
	}
	return out
}

// comparisonReference 将候选的纯对价结果绑定部署基准和市场版本；核验有效期单独保存，绝不填入官价真实EffectiveTo。
// 参数均为只读快照；返回供API/事务审计使用的非秘密证据。
func comparisonReference(preview deploymentPrice, doc catalog.PriceDocument) priceReferenceCheck {
	c := preview.ProposedOfficial
	check := priceReferenceCheck{Base: preview.Base, Status: c.Status, Origin: "official_snapshot", ModelVersion: c.ModelVersion, ReferenceHash: "", CatalogRevision: priceVersion(doc.Models[preview.Base]), PricingRulesHash: c.RulesHash, Reasons: c.Reasons, ReviewExpiresAt: c.ReviewExpiresAt, Comparison: &c}
	if c.Reference != nil {
		check.CheckedAt = c.Reference.CheckedAt
		check.ReferenceHash = c.Reference.Hash
		check.EffectiveFrom = c.Reference.EffectiveFrom
		check.EffectiveTo = c.Reference.EffectiveTo
		if len(c.Reference.SourceURLs) > 0 {
			check.Source = c.Reference.SourceURLs[0]
		}
	}
	if p, ok := pricing.ProfileForModel(c.ModelVersion); ok {
		check.Provider = p.Provider
	}
	return check
}

// effectivePriceReference 每次预览/同步重新比较当前候选，不能信任上轮verified覆盖新候选；持久化冲突必须显式复核才能解除。
// 参数为同一事务或只读连接与部署预览；存储异常向上传播，不允许降级放行自动调价。
func effectivePriceReference(ctx context.Context, db catalogReader, id string, preview deploymentPrice, doc catalog.PriceDocument) (priceReferenceCheck, error) {
	stored, err := readPriceReferenceCheck(ctx, db, id, preview.Base)
	if err != nil {
		return stored, err
	}
	if stored.Status == "conflict" || stored.Origin == "manual" {
		return stored, nil
	}
	fresh := comparisonReference(preview, doc)
	fresh.Revision = stored.Revision
	return fresh, nil
}

// persistReferenceDecision 在调用者事务追加核验变化证据并保存本地状态；相同证据不重复写历史。
// 自动任务和管理员复核共用；历史写失败必须阻止价格事务提交，不覆盖手工冲突的决策由调用方负责。
func persistReferenceDecision(ctx context.Context, tx *sql.Tx, id, actor, kind string, check priceReferenceCheck) error {
	// 派生修订不写入自身，避免摘要递归变化导致重复历史。
	check.Revision = ""
	var raw string
	err := tx.QueryRowContext(ctx, `SELECT value_json FROM proxy_config WHERE namespace=$1 AND key=$2`, priceReferenceNS, id).Scan(&raw)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var previous priceReferenceCheck
	if err == nil {
		if e := json.Unmarshal([]byte(raw), &previous); e != nil {
			return e
		}
		if priceVersion(previous) == priceVersion(check) {
			return nil
		}
	}
	if err = recordPriceHistory(ctx, tx, "price_reference_check", id, actor, kind, map[string]any{"reference": check}); err != nil {
		return err
	}
	return writeCatalogJSON(ctx, tx, priceReferenceNS, id, check)
}

// CheckDeploymentOfficialReference 显式重新核验当前Modelink候选与版本化官方快照，记录对照结果；不直接改价格。
// 平台管理员携带最新预览版本；旧窗口409，非法结构400，数据库或审计失败回滚。手工锁定冲突保留，不能被自动比较清除。
func CheckDeploymentOfficialReference(s Host, w http.ResponseWriter, r *http.Request) {
	actor := s.RequireManage(w, r)
	if actor == nil {
		return
	}
	var body struct {
		ID               string `json:"id"`
		ReferenceVersion string `json:"reference_version"`
		Version          string `json:"version"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	decoder.DisallowUnknownFields()
	var extra any
	if decoder.Decode(&body) != nil || decoder.Decode(&extra) != io.EOF || body.ID == "" || body.Version == "" || body.ReferenceVersion == "" {
		util.WriteError(w, 400, "invalid_request", "deployment and version required")
		return
	}
	if s.RecordStore() == nil {
		util.WriteError(w, 503, "unavailable", "model store unavailable")
		return
	}
	var result priceReferenceCheck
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
		stored, err := readPriceReferenceCheck(r.Context(), tx, body.ID, preview.Base)
		if err != nil {
			return err
		}
		if stored.Revision != body.ReferenceVersion {
			return errPriceConflict
		}
		if stored.Status == "conflict" && stored.Origin != "official_snapshot" {
			result = stored
			return nil
		}
		result = comparisonReference(preview, doc)
		return persistReferenceDecision(r.Context(), tx, body.ID, actor.UserID, string(actor.Kind), result)
	})
	if errors.Is(err, errPriceConflict) || errors.Is(err, sql.ErrNoRows) {
		util.WriteError(w, 409, "price_conflict", "deployment or reference changed; refresh comparison")
		return
	}
	if err != nil {
		util.WriteError(w, 500, "internal", "official reference check failed")
		return
	}
	util.WriteJSON(w, 200, result)
}

// attachOfficialComparisons 分别比较当前部署价和候选，现价有差异时仍允许自动更新到完整匹配的候选。
// pricePreview调用；只用实际上游精确型号，手工base_model无法把未知部署伪装为已知官价。
func attachOfficialComparisons(dep config.ModelEntry, p *deploymentPrice, now time.Time) {
	model := dep.ParamString("model", "")
	p.CurrentOfficial = pricing.CompareTariff(model, officialTariff(p.Current, p.CurrentTiers), now)
	p.ProposedOfficial = pricing.CompareTariff(model, officialTariff(p.Proposed, p.ProposedTiers), now)
	if p.Reason != "" {
		p.ProposedOfficial.Status = "unknown"
		p.ProposedOfficial.Reasons = append(p.ProposedOfficial.Reasons, p.Reason)
	}
}

// priceReferenceNow 读取宿主提供的只读时钟；未实现能力时使用真实 UTC 时间。
// 该依赖用于确定性检查快照过期，不提供 HTTP、环境或持久化参数绕过核验，也不改变账单时间。
func priceReferenceNow(h Host) time.Time {
	if clock, ok := h.(interface{ OfficialPriceTime() time.Time }); ok {
		return clock.OfficialPriceTime().UTC()
	}
	return time.Now().UTC()
}
