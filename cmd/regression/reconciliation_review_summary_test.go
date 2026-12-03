package regression

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestReconciliationReviewSummaryHTTP 验证两家上游经真实失败推理、入账、导入、结构化处理到摘要的完整后台流程。
// 使用本地合成 502 与独立 PostgreSQL schema，覆盖权限、重开、冻结来源、不可变导出和损坏读取；全部数据自动清理。
func TestReconciliationReviewSummaryHTTP(t *testing.T) {
	for _, platform := range []string{"newapi", "sub2api"} {
		t.Run(platform, func(t *testing.T) {
			h, owner, admin, _ := historyHarness(t, "messages", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("X-Oneapi-Request-ID", "review-failed-upstream")
				w.Header().Set("X-Client-Request-ID", "review-failed-client")
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte(`{"type":"error","error":{"type":"api_error","message":"Fixture upstream service unavailable"}}`))
			}))
			now := time.Now().UTC()
			from, to := now.Add(-time.Minute), now.Add(time.Minute)
			call := h.do("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 8, "messages": []any{map[string]any{"role": "user", "content": "Verify zero cost failure triage."}}})
			if call.status != http.StatusBadGateway {
				t.Fatalf("夹具必须真实产生502：%s", call.describe())
			}
			h.flushSpend()
			moneyBefore := h.moneyOf(t, owner)
			sourceBody := map[string]any{"name": "Review fixture", "platform": platform, "account_id": "7", "upstream_key_ids": []string{"3"}, "supplier_ids": []string{"history-credential"}, "timezone": "UTC"}
			source := h.ok("POST", "/reconciliation/sources", admin, sourceBody).json()
			sourcePath := "/reconciliation/sources/" + source["id"].(string)
			body := map[string]any{"from": from.Format(time.RFC3339Nano), "to": to.Format(time.RFC3339Nano), "quota_per_unit": "500000", "records": []any{}}
			unmatched := h.ok("POST", sourcePath+"/runs", admin, body).json()
			findings := unmatched["findings"].([]any)
			if len(findings) != 1 {
				t.Fatalf("真实失败应有单条本地尝试：%+v", findings)
			}
			localFinding := findings[0].(map[string]any)
			local := localFinding["xhub_record"].(map[string]any)
			if localFinding["xhub_amount"] != "0" || local["attempt_finalized"] != true || local["attempt_state"] != "response_observed" || local["status_code"] != float64(502) || local["upstream_id"] == "" {
				t.Fatalf("失败夹具未留下可核验终态：%+v", localFinding)
			}
			// 导入不证明采集完整；无供应商金额的失败可以人工确认，但不能伪称已经自动归类再重开。
			unmatchedPath := "/reconciliation/runs/" + unmatched["id"].(string) + "/resolutions"
			if got := h.do("POST", unmatchedPath, admin, map[string]any{"finding_id": localFinding["id"], "action": "reopen", "reason": "Review incomplete collection", "expected_revision": 0}); got.status != 400 {
				t.Fatalf("未完整采集不能先自动归类再重开：%s", got.describe())
			}
			h.ok("POST", unmatchedPath, admin, map[string]any{"finding_id": localFinding["id"], "action": "confirm_failure", "reason": "Administrator verified the complete failed response and no supplier charge", "cause": "service_unavailable", "expected_revision": 0})
			// record 构造两家平台同一消费证据，原始时间和身份由显式样本提供，不从来源补齐缺失字段。
			record := func(id string, stamp time.Time) map[string]any {
				return map[string]any{"request_id": id, "user_id": 7, "token_id": 3, "api_key_id": 3, "created_at": stamp.Format(time.RFC3339Nano), "type": 2, "model_name": local["model"], "model": local["model"], "quota": 0, "actual_cost": "0"}
			}
			failed := record(local["upstream_id"].(string), now)
			direct := record("direct-fixture", now)
			direct["quota"], direct["actual_cost"] = 5000, "0.01"
			before := record("before-fixture", from.Add(-time.Nanosecond))
			after := record("after-fixture", to)
			missing := record("missing-identity", now)
			delete(missing, "user_id")
			delete(missing, "token_id")
			delete(missing, "api_key_id")
			delete(missing, "type")
			body["records"] = []any{failed, direct, before, after, missing}
			run := h.ok("POST", sourcePath+"/runs", admin, body).json()
			if run["matched_count"] != float64(1) {
				t.Fatalf("供应商零账单必须与真实失败尝试关联：%+v", run)
			}
			path := "/reconciliation/runs/" + run["id"].(string)
			ids := map[string]string{}
			for _, raw := range run["findings"].([]any) {
				finding := raw.(map[string]any)
				ids[finding["request_id"].(string)] = finding["id"].(string)
			}
			failureID := ids[local["upstream_id"].(string)]
			directID := ids["direct-fixture"]
			if failureID == "" || directID == "" {
				t.Fatal("缺少失败或直连测试记录")
			}
			// 即使双方金额均为零，上游报告正用量或非法用量仍不能作为无用量失败归档。
			for _, usage := range []any{1, "unavailable"} {
				metered := record(local["upstream_id"].(string), now)
				metered["output_tokens"] = usage
				body["records"] = []any{metered}
				meteredRun := h.ok("POST", sourcePath+"/runs", admin, body).json()
				meteredFinding := meteredRun["findings"].([]any)[0].(map[string]any)
				if got := h.do("POST", "/reconciliation/runs/"+meteredRun["id"].(string)+"/resolutions", admin, map[string]any{"finding_id": meteredFinding["id"], "action": "confirm_failure", "reason": "This supplier usage must remain under review", "expected_revision": 0}); got.status != 400 {
					t.Fatalf("上游用量 %v 不应确认失败：%s", usage, got.describe())
				}
			}
			summary := h.ok("GET", path+"/review-summary", admin, nil).json()
			if summary["run_id"] != run["id"] || len(summary["resolutions"].(map[string]any)) != 0 {
				t.Fatalf("新批次不能继承其他批次人工处理：%+v", summary)
			}
			scope := summary["scope_reasons"].(map[string]any)
			missingReasons := []any{"missing_account", "missing_key"}
			if platform == "newapi" {
				missingReasons = append(missingReasons, "missing_event_type")
			}
			if len(scope) != 3 || !reflect.DeepEqual(scope[ids["before-fixture"]], []any{"before_period"}) || !reflect.DeepEqual(scope[ids["after-fixture"]], []any{"after_period"}) || !reflect.DeepEqual(scope[ids["missing-identity"]], missingReasons) {
				t.Fatalf("冻结范围解释或纳秒边界错误：%+v", scope)
			}
			for _, token := range []string{"", owner.key} {
				want := 403
				if token == "" {
					want = 401
				}
				if got := h.do("GET", path+"/review-summary", token, nil); got.status != want {
					t.Fatalf("未授权摘要应%d：%s", want, got.describe())
				}
				if got := h.do("POST", path+"/resolutions", token, map[string]any{}); got.status != want {
					t.Fatalf("未授权处理应%d：%s", want, got.describe())
				}
			}
			if got := h.do("GET", "/reconciliation/runs/missing/review-summary", admin, nil); got.status != 404 {
				t.Fatalf("未知批次应404：%s", got.describe())
			}
			exportBefore := h.ok("GET", path+"/export", admin, nil).text()
			reopened := h.ok("POST", path+"/resolutions", admin, map[string]any{"finding_id": failureID, "action": "reopen", "reason": "Review automatic failure classification", "expected_revision": 0}).json()
			if reopened["state"] != "open" || reopened["revision"] != float64(1) || reopened["category"] != nil {
				t.Fatalf("自动失败第一次重开错误：%+v", reopened)
			}
			confirmed := h.ok("POST", path+"/resolutions", admin, map[string]any{"finding_id": failureID, "action": "confirm_failure", "reason": "Verified fixture upstream returned service unavailable without usage", "cause": "service_unavailable", "expected_revision": 1}).json()
			if confirmed["state"] != "accepted" || confirmed["category"] != "request_failed" || confirmed["cause"] != "service_unavailable" {
				t.Fatalf("失败分类或根因未保存：%+v", confirmed)
			}
			for _, invalid := range []map[string]any{
				{"finding_id": directID, "action": "confirm_failure", "reason": "Must not hide supplier charge", "expected_revision": 0},
				{"finding_id": directID, "action": "confirm_direct_call", "reason": " ", "expected_revision": 0},
				{"finding_id": directID, "action": "accept_difference", "category": "request_failed", "reason": "Invalid category", "expected_revision": 0},
				{"finding_id": failureID, "action": "confirm_failure", "cause": "unsupported-cause", "reason": "Invalid cause", "expected_revision": 2},
			} {
				if got := h.do("POST", path+"/resolutions", admin, invalid); got.status != 400 {
					t.Fatalf("不充分证据或非法分类应400：%s", got.describe())
				}
			}
			directEvent := h.ok("POST", path+"/resolutions", admin, map[string]any{"finding_id": directID, "action": "confirm_direct_call", "reason": "Verified request came from supplier test console", "expected_revision": 0}).json()
			if directEvent["category"] != "direct_upstream" || directEvent["state"] != "accepted" {
				t.Fatalf("直连确认未保存：%+v", directEvent)
			}
			h.ok("POST", path+"/resolutions", admin, map[string]any{"finding_id": directID, "action": "reopen", "reason": "Recheck direct-call evidence", "expected_revision": 1})
			summary = h.ok("GET", path+"/review-summary", admin, nil).json()
			latest := summary["resolutions"].(map[string]any)
			if len(latest) != 2 || latest[failureID].(map[string]any)["cause"] != "service_unavailable" || latest[directID].(map[string]any)["state"] != "open" || latest[directID].(map[string]any)["category"] != nil {
				t.Fatalf("摘要必须反映最新处理，重开清除隐藏分类：%+v", latest)
			}
			if got := h.ok("GET", path+"/export", admin, nil).text(); got != exportBefore {
				t.Fatal("人工分类修改了冻结导出证据")
			}
			read := h.ok("GET", path, admin, nil).json()
			if !reflect.DeepEqual(read, run) || !reflect.DeepEqual(moneyBefore, h.moneyOf(t, owner)) {
				t.Fatal("人工分类改变了原批次或账户费用")
			}
			sourceBody["account_id"], sourceBody["upstream_key_ids"] = "9", []string{"99"}
			h.ok("PUT", sourcePath, admin, sourceBody)
			h.ok("DELETE", sourcePath, admin, nil)
			frozen := h.ok("GET", path+"/review-summary", admin, nil).json()
			if !reflect.DeepEqual(frozen, summary) {
				t.Fatal("修改或删除当前来源改变了历史范围/处理摘要")
			}
			rows, total, err := h.db.QueryAudit(t.Context(), iam.AuditFilter{ObjectID: failureID}, 50, 0)
			if err != nil || total != 2 || len(rows) != 2 {
				t.Fatalf("真实失败的重开与确认必须各有一条审计：%d %v", total, err)
			}
			// 损坏本测试 latest 文档模拟读取异常，不能把已确认事件显示成未处理的空成功。
			if _, err := h.db.Engine.Exec(`UPDATE kv SET body='{}' WHERE kind='reconciliation_resolution_latest' AND body::jsonb->>'finding_id'=? AND body::jsonb->>'run_id'=?`, failureID, run["id"]); err != nil {
				t.Fatal(err)
			}
			if got := h.do("GET", path+"/review-summary", admin, nil); got.status != 500 || !strings.Contains(got.text(), "reconciliation_storage") {
				t.Fatalf("损坏摘要必须返回明确500：%s", got.describe())
			}
			// 恢复同一测试事件，避免后续清理诊断受故障注入影响。
			raw, _ := json.Marshal(confirmed)
			if _, err := h.db.Engine.Exec(`UPDATE kv SET body=? WHERE kind='reconciliation_resolution_latest' AND body='{}'`, string(raw)); err != nil {
				t.Fatal(err)
			}
		})
	}
}
