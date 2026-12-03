package regression

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestReconciliationPeriodHTTP 验证两家平台的日周月入口、真实调用入账、整窗采集、幂等时效和事务回滚。
// 使用真实网关/PG及本地合成上游；无生产凭据，全部来源、指针、账单和审计随私有 schema 清理。
func TestReconciliationPeriodHTTP(t *testing.T) {
	for _, platform := range []string{"newapi", "sub2api"} {
		t.Run(platform, func(t *testing.T) {
			h, owner, admin, _ := historyHarness(t, "messages", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("X-Oneapi-Request-ID", "period-upstream")
				w.Header().Set("X-Client-Request-ID", "period-client")
				historyMessagesReply(w, []any{map[string]any{"type": "text", "text": "Billing period fixture."}}, false)
			}))
			h.ok("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 8, "messages": []any{map[string]any{"role": "user", "content": "Verify billing period."}}})
			h.flushSpend()
			h.store.DB.SetMaxOpenConns(1)
			now := time.Now().UTC()
			loc, _ := time.LoadLocation("Asia/Shanghai")
			day := now.In(loc).Format("2006-01-02")
			var quota, calls atomic.Int64
			quota.Store(5000)
			billing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Path == "/api/status" {
					writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
					return
				}
				if r.Header.Get("Authorization") != "Bearer period-test-token" {
					w.WriteHeader(401)
					return
				}
				row := map[string]any{"request_id": "period-upstream", "user_id": 7, "token_id": 3, "api_key_id": 3, "type": 2, "created_at": now.Format(time.RFC3339Nano), "model_name": "history-model", "model": "history-model", "quota": quota.Load(), "actual_cost": strconv.FormatFloat(float64(quota.Load())/500000, 'f', 5, 64)}
				if platform == "sub2api" {
					row["id"], row["request_id"] = 1, "client:period-client"
					writeJSON(w, map[string]any{"code": 0, "data": map[string]any{"items": []any{row}, "total": 1}})
					return
				}
				writeJSON(w, row)
				_, _ = w.Write([]byte("\n"))
				writeJSON(w, map[string]any{"success": true, "data": map[string]any{"count": 1}})
			}))
			defer billing.Close()
			sourceBody := map[string]any{"name": "Period source", "platform": platform, "base_url": billing.URL, "account_id": "7", "upstream_key_ids": []string{"3"}, "supplier_ids": []string{"history-credential"}, "timezone": "Asia/Shanghai", "credential": "period-test-token"}
			source := h.ok("POST", "/reconciliation/sources", admin, sourceBody).json()
			path := "/reconciliation/sources/" + source["id"].(string)
			periodPath := path + "/period?granularity=day&date=" + day
			view := h.ok("GET", periodPath, admin, nil).json()
			if view["run"] != nil || view["collected_at"] != nil || view["coverage"] != "collection_required" || view["can_collect"] != true || calls.Load() != 0 {
				t.Fatalf("首次读取不能采集或生成零费用：%+v calls=%d", view, calls.Load())
			}
			window := view["period"].(map[string]any)
			if window["date"] != day || !strings.HasSuffix(window["from"].(string), "Z") {
				t.Fatalf("账期应回显anchor并规范UTC：%+v", window)
			}
			input := view["collection_input"].(map[string]any)
			for _, token := range []string{"", owner.key} {
				want := 403
				if token == "" {
					want = 401
				}
				for _, deniedPath := range []string{periodPath, "/reconciliation/runs/unknown/review-summary"} {
					if got := h.do("GET", deniedPath, token, nil); got.status != want {
						t.Fatalf("新旧读取入口权限应%d：%s", want, got.describe())
					}
				}
			}
			first := h.ok("POST", path+"/runs", admin, input).json()
			view = h.ok("GET", periodPath, admin, nil).json()
			if view["coverage"] != "as_of" || view["run"].(map[string]any)["id"] != first["id"] || first["matched_count"] != float64(1) || first["from"] != window["from"] || first["to"] != window["to"] {
				t.Fatalf("进行中账期必须对应单次精确窗口：%+v", view)
			}
			firstCollected := view["collected_at"].(string)
			runPath := "/reconciliation/runs/" + first["id"].(string)
			exported := h.ok("GET", runPath+"/export", admin, nil).text()
			second := h.ok("POST", path+"/runs", admin, input).json()
			view = h.ok("GET", periodPath, admin, nil).json()
			if second["id"] != first["id"] || second["created_at"] != first["created_at"] || view["collected_at"].(string) <= firstCollected || h.ok("GET", runPath+"/export", admin, nil).text() != exported {
				t.Fatal("重复采集应刷新时效、保持原Run和导出")
			}
			for _, grain := range []string{"week", "month"} {
				other := h.ok("GET", path+"/period?granularity="+grain+"&date="+day, admin, nil).json()
				if other["run"] != nil || other["period"].(map[string]any)["date"] != day {
					t.Fatal("日快照不能相加或冒充周/月快照")
				}
			}
			// 单独拒绝指针审计，验证新增 Run、run.create 审计与指针修改同事务全部回滚。
			beforeRows, _ := h.store.ListKV("reconciliation_run")
			if _, err := h.db.Engine.Exec(`ALTER TABLE audit_logs ADD CONSTRAINT reject_period_snapshot CHECK (action <> 'reconciliation.period.snapshot') NOT VALID`); err != nil {
				t.Fatal(err)
			}
			quota.Store(10000)
			if got := h.do("POST", path+"/runs", admin, input); got.status != 500 {
				t.Fatalf("指针审计失败必须500：%s", got.describe())
			}
			afterRows, _ := h.store.ListKV("reconciliation_run")
			failedView := h.ok("GET", periodPath, admin, nil).json()
			if len(afterRows) != len(beforeRows) || failedView["run"].(map[string]any)["id"] != first["id"] || failedView["collected_at"] != view["collected_at"] {
				t.Fatal("失败事务留下新Run或改变指针")
			}
			if _, err := h.db.Engine.Exec(`ALTER TABLE audit_logs DROP CONSTRAINT reject_period_snapshot`); err != nil {
				t.Fatal(err)
			}
			changed := h.ok("POST", path+"/runs", admin, input).json()
			if changed["id"] == first["id"] {
				t.Fatal("不同上游金额应有独立不可变Run")
			}
			quota.Store(5000)
			h.ok("POST", path+"/runs", admin, input)
			view = h.ok("GET", periodPath, admin, nil).json()
			if view["run"].(map[string]any)["id"] != first["id"] {
				t.Fatal("A→B→A未选择最后采集，发生旧创建时间误选")
			}
			future := now.In(loc).AddDate(0, 0, 2).Format("2006-01-02")
			futureView := h.ok("GET", path+"/period?granularity=day&date="+future, admin, nil).json()
			beforeCalls := calls.Load()
			if futureView["can_collect"] != false || futureView["run"] != nil {
				t.Fatal("未来账期不应可采集")
			}
			for _, endpoint := range []string{"/jobs", "/runs"} {
				if got := h.do("POST", path+endpoint, admin, futureView["collection_input"]); got.status != 400 || !strings.Contains(got.text(), "period_not_started") {
					t.Fatalf("未来采集必须后端拒绝：%s", got.describe())
				}
			}
			if calls.Load() != beforeCalls {
				t.Fatal("未来范围校验前访问了上游")
			}
			for _, bad := range []string{"?granularity=year&date=" + day, "?granularity=day&date=bad"} {
				if got := h.do("GET", path+"/period"+bad, admin, nil); got.status != 400 {
					t.Fatal("非法账期输入应400")
				}
			}
			if got := h.do("GET", "/reconciliation/sources/missing/period", admin, nil); got.status != 404 {
				t.Fatal("未知来源应404")
			}
			// 欧洲冬令时切换使自然31日月长745小时；仍属于合法31个日历日，超出一纳秒必须拒绝。
			h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "berlin-credential"})
			berlinBody := map[string]any{"name": "Berlin month", "platform": platform, "base_url": billing.URL, "account_id": "7", "supplier_ids": []string{"berlin-credential"}, "timezone": "Europe/Berlin", "credential": "period-test-token"}
			berlinSource := h.ok("POST", "/reconciliation/sources", admin, berlinBody).json()
			berlinPath := "/reconciliation/sources/" + berlinSource["id"].(string)
			berlin := h.ok("GET", berlinPath+"/period?granularity=month&date=2026-10-15", admin, nil).json()
			berlinInput := berlin["collection_input"].(map[string]any)
			from, _ := time.Parse(time.RFC3339Nano, berlinInput["from"].(string))
			to, _ := time.Parse(time.RFC3339Nano, berlinInput["to"].(string))
			if to.Sub(from) != 745*time.Hour {
				t.Fatal("Berlin十月窗口未按31个日历日含DST计算")
			}
			queued := h.do("POST", berlinPath+"/jobs", admin, berlinInput)
			if queued.status != 202 {
				t.Fatalf("合法31日+1小时月账应可排队：%s", queued.describe())
			}
			h.ok("POST", "/reconciliation/jobs/"+queued.json()["id"].(string)+"/cancel", admin, nil)
			h.ok("POST", berlinPath+"/runs", admin, berlinInput)
			if h.ok("GET", berlinPath+"/period?granularity=month&date=2026-10-15", admin, nil).json()["coverage"] != "complete" {
				t.Fatal("封账后采集自然月应完整")
			}
			if got := h.do("POST", berlinPath+"/jobs", admin, map[string]any{"from": berlinInput["from"], "to": to.Add(time.Nanosecond).Format(time.RFC3339Nano)}); got.status != 400 {
				t.Fatal("不能无界放宽原31日上限")
			}
			// 只改显示名不改变范围；Key改动必须失去原范围指针，不可继续显示旧账单。
			sourceBody["name"] = "Renamed source"
			h.ok("PUT", path, admin, sourceBody)
			if h.ok("GET", periodPath, admin, nil).json()["run"] == nil {
				t.Fatal("重命名不应使范围失效")
			}
			sourceBody["upstream_key_ids"] = []string{"9"}
			h.ok("PUT", path, admin, sourceBody)
			if h.ok("GET", periodPath, admin, nil).json()["run"] != nil {
				t.Fatal("新Key范围不应串入原范围账单")
			}
			sourceBody["upstream_key_ids"] = []string{"3"}
			h.ok("PUT", path, admin, sourceBody)
			if _, err := h.db.Engine.Exec(`UPDATE kv SET body='{}' WHERE kind='reconciliation_period_snapshot'`); err != nil {
				t.Fatal(err)
			}
			if got := h.do("GET", periodPath, admin, nil); got.status != 500 {
				t.Fatalf("损坏指针不能退回旧批次或零金额：%s", got.describe())
			}
		})
	}
}
