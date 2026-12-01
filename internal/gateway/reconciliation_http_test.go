package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestReconciliationManagementBoundary 验证管理模块真实注册、严格JSON、账号范围与跨协议日志关联。
// 数据面使用真实记账边界写入冻结事实，HTTP与PG均不mock；夹具结束删除私有schema及测试上游。
func TestReconciliationManagementBoundary(t *testing.T) {
	f := newPermFixture(t)
	ctx := context.Background()
	billing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fixture-bill-secret" {
			w.WriteHeader(401)
			return
		}
		_, _ = w.Write([]byte(`{"success":true,"data":{"items":[{"user_id":7}],"total":1}}`))
	}))
	defer billing.Close()
	// call 定义最小管理边界驱动；失败信息只使用虚构凭据，调用者明确断言状态和业务结果。
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		var raw []byte
		if body != nil {
			raw, _ = json.Marshal(body)
		}
		status, data := f.call(f.admin, method, path, raw)
		if status != want {
			t.Fatalf("%s %s 应返回%d，实际%d: %s", method, path, want, status, data)
		}
		var out map[string]any
		if err := json.Unmarshal(data, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	for _, input := range []string{`{"unknown":true}`, `{} {}`, `[1]`} {
		if status, _ := f.call(f.admin, "POST", "/reconciliation/sources", []byte(input)); status != 400 {
			t.Fatal("管理接口必须拒绝未知字段和尾随数据")
		}
	}
	for _, method := range []string{"GET", "POST"} {
		if status, _ := f.call(f.member, method, "/reconciliation/sources", []byte(`{}`)); status != 403 {
			t.Fatal("普通账号不得读取或创建来源")
		}
	}
	call("POST", "/credentials", map[string]any{"credential_name": "bill-connection"}, 200)
	input := map[string]any{"name": "Scoped bill", "platform": "newapi", "base_url": billing.URL, "account_id": "7", "supplier_ids": []string{"bill-connection"}, "timezone": "UTC", "credential": "fixture-bill-secret"}
	source := call("POST", "/reconciliation/sources", input, 200)
	id := source["id"].(string)
	path := "/reconciliation/sources/" + id
	if source["has_credential"] != true || source["credential"] != nil {
		t.Fatal("公开来源必须隐藏授权")
	}
	list := call("GET", "/reconciliation/sources", nil, 200)
	if len(list["data"].([]any)) != 1 {
		t.Fatal("来源列表遗漏新记录")
	}
	if cap := call("POST", path+"/verify", nil, 200); cap["can_sync"] != true || cap["sample_count"] != float64(1) {
		t.Fatal("本人日志能力探测不正确", cap)
	}
	now := time.Now().UTC()
	diagnostic := `{"headers":{"X-Oneapi-Request-Id":["upstream-one"],"X-Client-Request-Id":["sub-two"]},"usage":{"input_tokens":10,"output_tokens":2,"credential":"do-not-export"}}`
	if err := f.db.RecordUsage(ctx, []iam.UsageRecord{{RequestID: "bill-local", TS: now, OwnerType: iam.OwnerPersonal, UserID: f.member.user.ID, Model: "display-name", UpstreamModel: "fixture-model", Supplier: "bill-connection", CallType: "messages", Status: "success", PromptTokens: 10, CompletionTokens: 2, Cost: .001, UpstreamResponse: diagnostic, PriceSnapshot: `{"rates":[]}`}}); err != nil {
		t.Fatal(err)
	}
	// 直接读取真实 PostgreSQL 旧账单路径，时间应来自自己的账本而非供应商日志。
	local, localErr := (&Server{IAM: f.db}).reconciliationLocal(ctx, reconciliation.Source{Platform: "newapi", SupplierNames: []string{"bill-connection"}}, now.Add(-time.Hour), now.Add(time.Hour))
	if localErr != nil || len(local) != 1 || local[0].Timestamp.IsZero() || now.Sub(local[0].Timestamp).Abs() > time.Second {
		t.Fatalf("旧账单时间未从数据库正确读取: %+v %v", local, localErr)
	}
	for _, platform := range []string{"newapi", "sub2api"} {
		if platform == "sub2api" {
			input["platform"] = platform
			call("PUT", path, input, 200)
		}
		record := map[string]any{"user_id": 7, "token_id": 3, "api_key_id": 3, "type": 2, "created_at": now.Format(time.RFC3339Nano), "model_name": "fixture-model", "quota": 500, "actual_cost": "0.001", "request_id": "upstream-one"}
		if platform == "sub2api" {
			record["request_id"] = "client:sub-two"
		}
		run := call("POST", path+"/runs", map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "quota_per_unit": "500000", "records": []any{record}}, 200)
		if run["matched_count"] != float64(1) {
			t.Fatalf("%s未关联真实数据库事实: %+v", platform, run)
		}
		finding := run["findings"].([]any)[0].(map[string]any)
		if finding["xhub_request_id"] != "bill-local" || finding["difference"] != "0" {
			t.Fatal("金额或请求关联不正确", finding)
		}
		runID := run["id"].(string)
		reviewPath := "/reconciliation/runs/" + runID + "/resolutions"
		findingID := finding["id"].(string)
		call("GET", reviewPath+"?finding_id="+findingID, nil, 200)
		call("GET", reviewPath+"?finding_id="+findingID+"&limit=invalid", nil, 400)
		for _, input := range []string{`{"actor":{"id":"forged"}}`, `{}`} {
			if status, _ := f.call(f.admin, "POST", reviewPath, []byte(input)); status != 400 {
				t.Fatalf("人工处理必须拒绝伪造身份和空参数: %d", status)
			}
		}
		resolution := call("POST", reviewPath, map[string]any{"finding_id": findingID, "action": "accept_difference", "reason": "Exact amounts verified; semantics remain limited", "expected_revision": 0}, 200)
		if resolution["actor"].(map[string]any)["id"] != f.admin.user.ID {
			t.Fatal("人工处理身份必须来自管理员会话")
		}
		if status, _ := f.call(f.member, "GET", reviewPath+"?finding_id="+findingID, nil); status != 403 {
			t.Fatal("普通用户不能读取人工处理历史")
		}
		call("GET", reviewPath+"?finding_id="+findingID+"&limit=1&before_revision=2", nil, 200)
		call("GET", "/reconciliation/runs/"+runID, nil, 200)
		exported := call("GET", "/reconciliation/runs/"+runID+"/export", nil, 200)
		raw, _ := json.Marshal(exported)
		if strings.Contains(string(raw), "do-not-export") || strings.Contains(string(raw), "fixture-bill-secret") {
			t.Fatal("证据导出不得公开非账单信息")
		}
		call("GET", "/reconciliation/runs?source_id="+id, nil, 200)
	}
	call("GET", "/reconciliation/runs/missing", nil, 404)
	call("POST", path+"/runs", map[string]any{"from": "bad", "to": "bad"}, 400)
	call("DELETE", path, nil, 200)
	call("DELETE", path, nil, 404)
}
