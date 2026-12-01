package gateway

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestReconciliationCollectionBoundary 验证真实管理路由的任务202契约、来源隔离、取消和计划版本冲突。
// 使用真实鉴权与PostgreSQL独立schema；不启动后台采集，不依赖外部凭据，夹具退出时删除全部数据。
func TestReconciliationCollectionBoundary(t *testing.T) {
	f := newPermFixture(t)
	// call 在真实管理员会话中执行请求；参数指定期望状态，返回公开JSON以检查敏感字段和业务状态。
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		raw, _ := json.Marshal(body)
		status, data := f.call(f.admin, method, path, raw)
		if status != want {
			t.Fatalf("%s %s 应为%d，实际%d: %s", method, path, want, status, data)
		}
		if strings.Contains(string(data), "lease_token") || strings.Contains(string(data), "fixture-private-token") {
			t.Fatal("任务或计划公开了内部凭据")
		}
		var out map[string]any
		if err := json.Unmarshal(data, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	call("POST", "/credentials", map[string]any{"credential_name": "job-supplier"}, 200)
	source := call("POST", "/reconciliation/sources", map[string]any{"name": "Job scope", "platform": "newapi", "base_url": "http://127.0.0.1:1", "account_id": "7", "supplier_ids": []string{"job-supplier"}, "timezone": "UTC", "credential": "fixture-private-token"}, 200)
	path := "/reconciliation/sources/" + source["id"].(string)
	if schedule := call("GET", path+"/schedule", nil, 200); schedule["enabled"] != false {
		t.Fatal("新来源不应默认启用定时采集")
	}
	for _, malformed := range []string{`{"unknown":true}`, `{} {}`, `[1]`} {
		for _, route := range []struct{ method, suffix string }{{"POST", "/jobs"}, {"PUT", "/schedule"}} {
			if status, _ := f.call(f.admin, route.method, path+route.suffix, []byte(malformed)); status != 400 {
				t.Fatal("任务和计划必须拒绝非严格JSON")
			}
		}
	}
	for _, route := range []struct{ method, path string }{{"GET", "/reconciliation/jobs"}, {"GET", path + "/schedule"}, {"POST", path + "/jobs"}, {"PUT", path + "/schedule"}} {
		if status, _ := f.call(f.member, route.method, route.path, []byte(`{}`)); status != 403 {
			t.Fatal("普通用户不得管理采集")
		}
	}
	plan := call("PUT", path+"/schedule", map[string]any{"enabled": true, "hour": 2, "lookback_days": 3}, 200)
	if plan["next_run"] == nil || plan["version"] == "" {
		t.Fatal("启用计划未生成下次时间和版本")
	}
	call("PUT", path+"/schedule", map[string]any{"enabled": false, "hour": 2, "lookback_days": 3, "version": "outdated"}, 409)
	call("PUT", path+"/schedule", map[string]any{"enabled": false, "hour": 2, "lookback_days": 3, "version": plan["version"]}, 200)
	call("PUT", path+"/schedule", map[string]any{"hour": 25, "lookback_days": 3}, 400)
	input := map[string]any{"from": "2026-12-01", "to": "2026-12-01"}
	job := call("POST", path+"/jobs", input, 202)
	id := job["id"].(string)
	jobPath := "/reconciliation/jobs/" + id
	if job["state"] != "queued" {
		t.Fatal("API应在完成采集前返回queued")
	}
	if duplicate := call("POST", path+"/jobs", input, 202); duplicate["id"] != id {
		t.Fatal("同范围在途任务应去重")
	}
	call("POST", path+"/jobs", map[string]any{"from": "2026-11-30", "to": "2026-11-30"}, 409)
	if got := call("GET", jobPath, nil, 200); got["source_id"] != source["id"] {
		t.Fatal("任务来源不一致")
	}
	if list := call("GET", "/reconciliation/jobs?source_id="+source["id"].(string), nil, 200); len(list["data"].([]any)) != 1 {
		t.Fatal("任务列表未返回已持久化任务")
	}
	if list := call("GET", "/reconciliation/jobs?source_id=another-source", nil, 200); len(list["data"].([]any)) != 0 {
		t.Fatal("任务跨来源泄漏")
	}
	if canceled := call("POST", jobPath+"/cancel", nil, 200); canceled["state"] != "canceled" {
		t.Fatal("取消未持久化")
	}
	call("POST", jobPath+"/cancel", nil, 409)
	call("GET", "/reconciliation/jobs/missing", nil, 404)
	call("POST", "/reconciliation/jobs/missing/cancel", nil, 404)
	call("GET", "/reconciliation/sources/missing/schedule", nil, 404)
	second := call("POST", path+"/jobs", input, 202)
	call("DELETE", path, nil, 200)
	if stopped := call("GET", "/reconciliation/jobs/"+second["id"].(string), nil, 200); stopped["state"] != "canceled" {
		t.Fatal("删除来源后仍遗留在途任务")
	}
}
