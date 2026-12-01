package models

import (
	"context"
	"encoding/json"
	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
	"github.com/sunqirui1987/xhub/internal/store"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// officialClockHost 提供模型模块隔离的核验时钟，避免生产时间或认证时钟参与快照边界单测。
type officialClockHost struct {
	modelTestHost
	at time.Time
	st *store.Store
}

// OfficialPriceTime 返回只读测试时刻；无网络、数据库或认证时间副作用。
func (h *officialClockHost) OfficialPriceTime() time.Time { return h.at }

// RecordStore 向单元服务边界提供独占PG实例；nil测试仍返回nil，不访问共享业务数据。
func (h *officialClockHost) RecordStore() *store.Store { return h.st }

// TestOfficialTariffAdapter 保留归一单价、TTL和左开右闭范围；单位100万不得再除一次，缺价保持空以便unknown。
func TestOfficialTariffAdapter(t *testing.T) {
	rates := []catalog.Rate{{Measure: "token", Side: "cache_write", Variant: "1h", Window: "all", USD: .000002, UnitSize: 1000000}}
	flat := officialTariff(rates, nil)
	if len(flat) != 1 || flat[0].Rates[0].USDPerToken != "2e-06" || flat[0].Rates[0].Variant != "1h" {
		t.Fatalf("费率语义丢失: %+v", flat)
	}
	tiers := officialTariff(nil, []catalog.MarketTier{{InputRange: [2]int{10, 100}, OutputRange: [2]int{0, 20}, Rates: rates}})
	if tiers[0].InputRange != [2]int64{10, 100} || tiers[0].OutputRange != [2]int64{0, 20} {
		t.Fatalf("范围丢失: %+v", tiers)
	}
	if len(officialTariff(nil, nil)) != 0 {
		t.Fatal("无价被伪造")
	}
}

// TestOfficialReferencePreviewVersion 验证未知型号不借base冒充官价、时效边界使旧预览失效；固定时钟，无存储。
func TestOfficialReferencePreviewVersion(t *testing.T) {
	var row map[string]any
	_ = json.Unmarshal([]byte(`{"pricing_rules_v2":[{"details_v2":{"ncache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":1},"output":{"unit_name":"token","unit_size":1000000,"unit_price_usd":5},"cache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":0.1},"c_cache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":1.25},"c_1h_cache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":2}}}]}`), &row)
	dep := config.ModelEntry{ModelName: "public", LiteLLMParams: map[string]any{"model": "claude-haiku-4-5-20251001"}, ModelInfo: map[string]any{"id": "id", "db_model": true, "base_model": "base"}}
	doc := catalog.PriceDocument{Models: map[string]map[string]any{"base": row}}
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	p := pricePreviewAt(dep, doc, now)
	if p.ProposedOfficial.Status != "verified" {
		t.Fatalf("完整价无法核验: %+v", p.ProposedOfficial)
	}
	check := comparisonReference(p, doc)
	if check.Origin != "official_snapshot" || check.Provider != "anthropic" || check.EffectiveTo != "" || check.ReviewExpiresAt != "2026-12-08T00:00:00Z" || check.ReferenceHash == "" {
		t.Fatalf("证据边界错误: %+v", check)
	}
	expired := pricePreviewAt(dep, doc, now.Add(7*24*time.Hour))
	if expired.Version == p.Version || expired.ProposedOfficial.Status != "expired" {
		t.Fatal("到期未失效预览")
	}
	dep.LiteLLMParams["model"] = "unknown"
	unknown := pricePreviewAt(dep, doc, now)
	if unknown.ProposedOfficial.Status != "unknown" || unknown.ProposedOfficial.ModelVersion != "unknown" {
		t.Fatal("base_model覆盖了实际上游身份")
	}
	host := &officialClockHost{at: now}
	if priceReferenceNow(host) != now {
		t.Fatal("没有使用核验时钟")
	}
	if time.Since(priceReferenceNow(&modelTestHost{})) > time.Second {
		t.Fatal("无注入不使用真实时间")
	}
}

// TestOfficialReferenceHTTPFailures 覆盖权限、无存储、超长/未知字段/多JSON/空ID请求；均无外部写入，无需清理。
func TestOfficialReferenceHTTPFailures(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		allow      bool
		want       int
	}{{"unauthorized", `{}`, false, 401}, {"empty", `{}`, true, 400}, {"unknown", `{"id":"x","version":"v","extra":1}`, true, 400}, {"trailing", `{"id":"x","version":"v"}{}`, true, 400}, {"oversized", `{"id":"` + strings.Repeat("x", 9000) + `","version":"v"}`, true, 400}, {"storage", `{"id":"x","version":"v","reference_version":"r"}`, true, 503}} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			CheckDeploymentOfficialReference(&priceHost{allow: tc.allow}, w, httptest.NewRequest(http.MethodPost, "/price/deployments/reference/check", strings.NewReader(tc.body)))
			if w.Code != tc.want {
				t.Fatalf("状态=%d want=%d body=%s", w.Code, tc.want, w.Body.String())
			}
		})
	}
}

// TestOfficialReferencePersistence 验证显式重核事务、未知不误报、去重、人工锁保留、解除后重核及存储失败；真实PG私有schema自动清理。
func TestOfficialReferencePersistence(t *testing.T) {
	st := openPriceStore(t)
	h := &officialClockHost{st: st, at: time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)}
	ctx := context.Background()
	dep := config.ModelEntry{ModelName: "test", LiteLLMParams: map[string]any{"model": "unregistered"}, ModelInfo: map[string]any{"id": "test", "db_model": true, "base_model": "base"}}
	doc := catalog.PriceDocument{Version: 1, Models: map[string]map[string]any{}}
	if err := st.UpsertProxyModel(store.ProxyModel{ID: "test", ModelName: dep.ModelName, Params: dep.LiteLLMParams, Info: dep.ModelInfo}); err != nil {
		t.Fatal(err)
	}
	if err := st.PutConfig(marketSnapshotNS, "catalog", doc); err != nil {
		t.Fatal(err)
	}
	p := pricePreviewAt(dep, doc, h.at)
	// 冻结同一次读取的证据修订再调用真实处理器；返回业务JSON，错误状态按调用方断言。
	call := func(want int) priceReferenceCheck {
		t.Helper()
		current, err := readPriceReferenceCheck(ctx, st.DB, "test", "base")
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{"id": "test", "version": p.Version, "reference_version": current.Revision})
		w := httptest.NewRecorder()
		CheckDeploymentOfficialReference(h, w, httptest.NewRequest("POST", "/price/deployments/reference/check", strings.NewReader(string(raw))))
		if w.Code != want {
			t.Fatalf("核验响应=%d want=%d body=%s", w.Code, want, w.Body.String())
		}
		var check priceReferenceCheck
		_ = json.Unmarshal(w.Body.Bytes(), &check)
		return check
	}
	first := call(200)
	if first.Status != "unknown" || first.Origin != "official_snapshot" {
		t.Fatalf("未知价卡变成可通过: %+v", first)
	}
	rows, err := st.ListConfig(priceHistoryNS)
	if err != nil || len(rows) != 1 {
		t.Fatal("缺少核验历史", err)
	}
	currentDecision, readErr := effectivePriceReference(ctx, st.DB, "test", p, doc)
	if readErr != nil || currentDecision.Status != "unknown" || currentDecision.Origin != "official_snapshot" || currentDecision.Revision == "" {
		t.Fatal("未知候选未按当前规则重新计算并保留修订")
	}
	call(200)
	rows, _ = st.ListConfig(priceHistoryNS)
	if len(rows) != 1 {
		t.Fatal("重复核验产生重复历史")
	}
	if err = st.PutConfig(priceReferenceNS, "test", priceReferenceCheck{Base: "base", Origin: "manual", Status: "conflict", Source: "https://provider.example/pricing", Reasons: []string{"Manual review"}}); err != nil {
		t.Fatal(err)
	}
	if call(200).Status != "conflict" {
		t.Fatal("显式自动比较清除人工锁")
	}
	stored, _ := readPriceReferenceCheck(ctx, st.DB, "test", "base")
	effective, err := effectivePriceReference(ctx, st.DB, "test", p, doc)
	if err != nil || effective.Revision != stored.Revision || effective.Status != "conflict" {
		t.Fatal("预览丢失同一修订冲突")
	}
	if err = st.PutConfig(priceReferenceNS, "test", priceReferenceCheck{Base: "base", Origin: "manual", Status: "cleared"}); err != nil {
		t.Fatal(err)
	}
	effective, err = effectivePriceReference(ctx, st.DB, "test", p, doc)
	if err != nil || effective.Status != "unverified" || effective.Origin != "manual" {
		t.Fatal("人工解除未经重核即放行")
	}
	if call(200).Origin != "official_snapshot" {
		t.Fatal("重新核验没有替换已解除人工记录")
	}
	// 审计失败必须回滚参考写入，不能只留下一个未经审计的verified/unknown状态。
	if _, err = st.DB.Exec(`DELETE FROM proxy_config WHERE namespace=$1 AND key=$2`, priceReferenceNS, "test"); err != nil {
		t.Fatal(err)
	}
	if _, err = st.DB.Exec(`ALTER TABLE proxy_config ADD CONSTRAINT reject_reference_audit CHECK (namespace <> 'deployment_price_history' OR value_json::jsonb->>'action' <> 'price_reference_check') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	call(500)
	after, err := readPriceReferenceCheck(ctx, st.DB, "test", "base")
	if err != nil || after.Origin != "" {
		t.Fatal("失败事务仍保存参考")
	}
}
