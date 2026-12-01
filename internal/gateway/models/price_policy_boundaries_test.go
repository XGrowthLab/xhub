package models

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/internal/store"
)

// pricePolicyBoundaryRequest 直接调用待测管理处理器并返回完整响应；参数为宿主、处理器及请求内容。
// 用于权限、不可用存储和事务故障测试，不开启监听端口，持久化副作用由各测试的独占 schema 回收。
func pricePolicyBoundaryRequest(h Host, handler func(Host, http.ResponseWriter, *http.Request), method, path, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	handler(h, w, httptest.NewRequest(method, path, strings.NewReader(body)))
	return w
}

// TestPricePolicyUnavailableAndHistoryValidation 验证价格策略、人工核验和审计读取不会把未授权或缺存储伪装为成功。
// 无数据库前置；正常格式请求在存储缺失时返回503，缺历史部署标识返回400，未授权优先拒绝，无数据需要清理。
func TestPricePolicyUnavailableAndHistoryValidation(t *testing.T) {
	for _, tc := range []struct {
		name, method, path, body string
		handler                  func(Host, http.ResponseWriter, *http.Request)
		allow                    bool
		want                     int
	}{
		{"policy missing store", "POST", "/price/deployments/policy", `{"id":"fixture","version":"v1","mode":"manual"}`, SetDeploymentPricePolicy, true, 503},
		{"reference missing store", "POST", "/price/deployments/reference", `{"id":"fixture","version":"v1","reference_version":"r1","status":"conflict","source_url":"https://provider.example/pricing","note":"Review"}`, SetDeploymentPriceReference, true, 503},
		{"history missing store", "GET", "/price/deployments/history?deployment_id=fixture", "", DeploymentPriceHistory, true, 503},
		{"history missing deployment", "GET", "/price/deployments/history", "", DeploymentPriceHistory, true, 400},
		{"policy unauthorized", "POST", "/price/deployments/policy", "{}", SetDeploymentPricePolicy, false, 401},
		{"reference unauthorized", "POST", "/price/deployments/reference", "{}", SetDeploymentPriceReference, false, 401},
		{"history unauthorized", "GET", "/price/deployments/history", "", DeploymentPriceHistory, false, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := pricePolicyBoundaryRequest(&priceHost{allow: tc.allow}, tc.handler, tc.method, tc.path, tc.body)
			if w.Code != tc.want {
				t.Fatalf("管理失败边界应返回%d，实际%d：%s", tc.want, w.Code, w.Body.String())
			}
		})
	}
}

// TestPricePolicyStoredEvidenceFailure 验证真实PG中的坏策略/坏核验不能回退为可自动调价的默认值。
// 测试独占schema中的完整原文、未知模式和旧记录缺状态；数据库关闭后读取及历史接口显式失败，夹具自动清理。
func TestPricePolicyStoredEvidenceFailure(t *testing.T) {
	st := openPriceStore(t)
	ctx := t.Context()
	for _, tc := range []struct {
		name, namespace, raw string
		wantError            bool
	}{
		{"policy malformed", pricePolicyNS, `{`, true},
		{"policy unknown mode", pricePolicyNS, `{"mode":"unknown"}`, true},
		{"legacy policy without reference", pricePolicyNS, `{"mode":"manual"}`, false},
		{"reference malformed", priceReferenceNS, `{`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := st.DB.ExecContext(ctx, `INSERT INTO proxy_config(namespace,key,value_json) VALUES($1,'fixture',$2) ON CONFLICT(namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json`, tc.namespace, tc.raw); err != nil {
				t.Fatal(err)
			}
			var err error
			if tc.namespace == pricePolicyNS {
				var policy deploymentPricePolicy
				policy, err = readPricePolicy(ctx, st.DB, "fixture")
				if !tc.wantError && (policy.Mode != "manual" || policy.ReferenceStatus != "unverified") {
					t.Fatalf("旧记录只能保持人工、未核验：%+v", policy)
				}
			} else {
				_, err = readPriceReferenceCheck(ctx, st.DB, "fixture", "base")
			}
			if (err != nil) != tc.wantError {
				t.Fatalf("坏证据应显式失败=%v，实际err=%v", tc.wantError, err)
			}
		})
	}
	if err := st.DB.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := readPricePolicy(ctx, st.DB, "fixture"); err == nil {
		t.Fatal("策略存储故障不得伪装成默认人工策略")
	}
	if _, err := readPriceReferenceCheck(ctx, st.DB, "fixture", "base"); err == nil {
		t.Fatal("核验存储故障不得伪装成未核验")
	}
	w := pricePolicyBoundaryRequest(&priceHost{store: st, allow: true}, DeploymentPriceHistory, "GET", "/price/deployments/history?deployment_id=fixture", "")
	if w.Code != 500 || !strings.Contains(w.Body.String(), "price history unavailable") {
		t.Fatalf("审计存储故障不得伪装成空历史：%d %s", w.Code, w.Body.String())
	}
}

// TestPricePolicyAuditFailureRollsBack 验证人工策略变更和冲突解除的审计失败会回滚完整事务。
// 在真实PG独占schema安装仅拒绝新审计的约束；成功基线后制造失败，原策略/核验/部署字节及历史数量均不变，schema自动清理。
func TestPricePolicyAuditFailureRollsBack(t *testing.T) {
	st := openPriceStore(t)
	h := &priceHost{store: st, allow: true}
	ctx := t.Context()
	const id = "policy-audit-rollback"
	if err := st.UpsertProxyModel(store.ProxyModel{ID: id, ModelName: id, Params: map[string]any{"model": id, "input_cost_per_token": .000001}, Info: map[string]any{"base_model": "unknown-base", "pricing_source": "manual"}}); err != nil {
		t.Fatal(err)
	}
	var preview deploymentPrice
	if err := st.MarketTransaction(ctx, func(tx *sql.Tx) error {
		dep, err := readPriceDeployment(ctx, tx, id)
		if err != nil {
			return err
		}
		doc, err := marketDocument(ctx, tx)
		preview = pricePreview(dep, doc)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	policyBody, _ := json.Marshal(map[string]any{"id": id, "version": preview.Version, "mode": "manual"})
	referenceBody, _ := json.Marshal(map[string]any{"id": id, "version": preview.Version, "reference_version": priceReferenceRevision(""), "status": "conflict", "source_url": "https://provider.example/pricing", "note": "Preserve this conflict"})
	for _, tc := range []struct {
		handler func(Host, http.ResponseWriter, *http.Request)
		body    []byte
	}{
		{SetDeploymentPricePolicy, policyBody}, {SetDeploymentPriceReference, referenceBody},
	} {
		w := pricePolicyBoundaryRequest(h, tc.handler, "POST", "/fixture", string(tc.body))
		if w.Code != 200 {
			t.Fatalf("建立真实成功基线失败：%d %s", w.Code, w.Body.String())
		}
	}
	// 快照读取原始持久化字节，避免仅比较模式漏掉授权时间或审核证据被部分写入。
	snapshot := func() string {
		t.Helper()
		var raw string
		if err := st.DB.QueryRowContext(ctx, `SELECT json_build_array((SELECT json_agg(c ORDER BY namespace,key) FROM proxy_config c WHERE namespace IN ('deployment_price_policy','deployment_price_reference','deployment_price_history')),(SELECT row_to_json(m) FROM proxy_models m WHERE id=$1))::text`, id).Scan(&raw); err != nil {
			t.Fatal(err)
		}
		return raw
	}
	before := snapshot()
	// NOT VALID保留此前成功历史；只拒绝后续插入，确保失败来自同一事务中的审计步骤。
	if _, err := st.DB.ExecContext(ctx, `ALTER TABLE proxy_config ADD CONSTRAINT reject_new_price_audit CHECK(namespace <> 'deployment_price_history') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	check, err := readPriceReferenceCheck(ctx, st.DB, id, preview.Base)
	if err != nil {
		t.Fatal(err)
	}
	referenceBody, _ = json.Marshal(map[string]any{"id": id, "version": preview.Version, "reference_version": check.Revision, "status": "cleared", "source_url": "https://provider.example/pricing", "note": "Attempt to clear conflict"})
	for _, tc := range []struct {
		name    string
		handler func(Host, http.ResponseWriter, *http.Request)
		body    []byte
	}{
		{"policy audit rollback", SetDeploymentPricePolicy, policyBody},
		{"reference audit rollback", SetDeploymentPriceReference, referenceBody},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := pricePolicyBoundaryRequest(h, tc.handler, "POST", "/fixture", string(tc.body))
			if w.Code != 500 {
				t.Fatalf("审计失败必须拒绝提交：%d %s", w.Code, w.Body.String())
			}
			if after := snapshot(); after != before {
				t.Fatalf("审计失败后原策略、核验或部署发生部分写入：\nbefore=%s\nafter=%s", before, after)
			}
		})
	}
}
