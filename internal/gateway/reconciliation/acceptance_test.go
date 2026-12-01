package reconciliation

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// TestExplicitBillingCurrency 验证显式非美元不与XHub美元比较、进入美元总额或制造差额，原币金额始终保留。
// 同时覆盖两种平台、无字段USD契约、明确USD及非法币种；纯内存，不修改真实账单。
func TestExplicitBillingCurrency(t *testing.T) {
	from := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for _, platform := range []string{"newapi", "sub2api"} {
		for _, currency := range []any{"CNY", "EUR", "", nil, "USD", " usd ", "absent"} {
			src := fixtureSource()
			src.Platform = platform
			row := fixtureRecord()
			row["actual_cost"] = "0.001"
			row["total_cost"] = "0.001"
			row["currency"] = currency
			if currency == "absent" {
				delete(row, "currency")
			}
			local := []LocalRecord{{RequestID: "call", Supplier: "supplier-a", Model: "fixture-model", Amount: "0.001", UpstreamID: "upstream-1"}}
			run := compare(src, []map[string]any{row}, local, "500000", from, from.AddDate(0, 0, 1))
			finding := run.Findings[0]
			supported := currency == "USD" || currency == " usd " || currency == "absent"
			if supported {
				if finding.Status != "amounts_equal" || run.Totals.SupplierUSD != "0.001" || run.Totals.UnknownAmounts != 0 {
					t.Fatalf("美元契约被破坏: %s %v %+v", platform, currency, run)
				}
				continue
			}
			if finding.Status != "unsupported" || finding.SupplierAmount != "" || finding.Difference != "" || !contains(finding.Reasons, "unsupported_currency") || run.Totals.SupplierUSD != "0" || run.Totals.XHubUSD != "0.001" || run.Totals.DifferenceUSD != "0" || run.Totals.UnknownAmounts != 1 || run.Totals.NoncomparableCurrencyRecords != 1 {
				t.Fatalf("非美元误进入金额比较: %s %v %+v", platform, currency, run)
			}
			if finding.SupplierRecord["currency"] != currency || finding.SupplierRecord["actual_cost"] != "0.001" || finding.PricingAnalysis.BaseUSD != "" || finding.PricingAnalysis.ObservedUSD != "" {
				t.Fatalf("外币原始证据或参考输入错误: %+v", finding)
			}
		}
	}
}

// TestSub2PersistentPageIDs 验证正常稳定分页成功、同页/跨页重复和缺失主键失败，不用request_id冒充主键。
// HTTP只由本机临时服务提供，测试自动关闭；任何异常不能返回完整标志或可发布流水。
func TestSub2PersistentPageIDs(t *testing.T) {
	for _, mode := range []string{"valid", "cross_page_duplicate", "same_page_duplicate", "changed_duplicate", "missing_id", "zero_id"} {
		t.Run(mode, func(t *testing.T) {
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				page := r.URL.Query().Get("page")
				id := any(1)
				if mode == "valid" && page == "2" {
					id = 2
				}
				if mode == "missing_id" {
					id = nil
				}
				if mode == "zero_id" {
					id = 0
				}
				record := map[string]any{"id": id, "request_id": "same-request-is-not-a-primary-key", "actual_cost": "0.001"}
				if mode == "changed_duplicate" && page == "2" {
					record["actual_cost"] = "0.002"
				}
				part := []any{record}
				if mode == "same_page_duplicate" {
					part = append(part, record)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"items": part, "total": 2}})
			}))
			defer up.Close()
			svc := Service{Store: memoryStore{}, Key: "fixture"}
			src := fixtureSource()
			src.Platform = "sub2api"
			src.BaseURL = up.URL
			src.Credential = "fixture"
			src, err := svc.Save(context.Background(), "", src)
			if err != nil {
				t.Fatal(err)
			}
			_, raw, _ := svc.Source(src.ID)
			rows, _, complete, err := svc.collect(context.Background(), src, raw, time.Now().Add(-time.Hour), time.Now())
			if mode == "valid" {
				if err != nil || !complete || len(rows) != 2 {
					t.Fatalf("稳定不同id分页应成功: %v %v %d", err, complete, len(rows))
				}
				return
			}
			status, code := StringError(err)
			if status != 502 || code != "reconciliation_collection_incomplete" || complete || len(rows) != 0 {
				t.Fatalf("错误分页不得冒充完整: %s %v %v %+v", mode, err, complete, rows)
			}
		})
	}
}

// TestNewAPISingleExportIdentity 验证单次完整API导出中不可区分事件被拒绝，而不同内容的同请求记录保留给歧义判断。
// 展示id不同不代表两笔稳定事件；本机HTTP临时服务自动关闭，失败不得返回可发布的流水。
func TestNewAPISingleExportIdentity(t *testing.T) {
	for _, mode := range []string{"distinct", "same_display_id", "different_display_id"} {
		t.Run(mode, func(t *testing.T) {
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/status" {
					_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
					return
				}
				first := map[string]any{"id": 1, "request_id": "same-request", "quota": 7}
				second := map[string]any{"id": 1, "request_id": "same-request", "quota": 7}
				if mode == "different_display_id" {
					second["id"] = 2
				}
				if mode == "distinct" {
					second["quota"] = 8
				}
				enc := json.NewEncoder(w)
				_ = enc.Encode(first)
				_ = enc.Encode(second)
				_ = enc.Encode(map[string]any{"success": true, "data": map[string]any{"count": 2}})
			}))
			defer up.Close()
			svc := Service{Store: memoryStore{}, Key: "fixture"}
			src := fixtureSource()
			src.BaseURL, src.Credential = up.URL, "fixture"
			src, err := svc.Save(context.Background(), "", src)
			if err != nil {
				t.Fatal(err)
			}
			_, raw, _ := svc.Source(src.ID)
			rows, _, complete, err := svc.collect(context.Background(), src, raw, time.Now().Add(-time.Hour), time.Now())
			if mode == "distinct" {
				if err != nil || !complete || len(rows) != 2 {
					t.Fatalf("不同内容不能以请求ID合并: %v %v %+v", err, complete, rows)
				}
				return
			}
			status, code := StringError(err)
			if status != 502 || code != "reconciliation_collection_incomplete" || complete || len(rows) != 0 {
				t.Fatalf("不可区分事件不能去重后标完整: %s %v %v %+v", mode, err, complete, rows)
			}
		})
	}
}
