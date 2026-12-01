package regression

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

// TestModelContractMarketPriceReferenceCAS 验证真实 PostgreSQL 单连接池和 HTTP 路由上的核验乐观锁。
// 无外部来源或推理调用；缺版本400、旧清除409、同版本并发仅一次提交，且审计与记录一致；harness 删除独占 schema。
func TestModelContractMarketPriceReferenceCAS(t *testing.T) {
	h := newHarness(t)
	h.store.DB.SetMaxOpenConns(1)
	admin := h.adminSession()
	created := h.ok("POST", "/model/new", admin, map[string]any{
		"model_name":     "reference-cas-fixture",
		"litellm_params": map[string]any{"model": "reference-cas-fixture", "api_base": h.credentialAPIBase(), "api_key": "sk-synthetic-reference-cas", "custom_llm_provider": "openai", "input_cost_per_token": .000001, "output_cost_per_token": .000002},
		"model_info":     map[string]any{"pricing_source": "manual", "transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}},
	}).json()
	id := created["model_info"].(map[string]any)["id"].(string)
	t.Cleanup(func() { h.do("POST", "/model/delete", admin, map[string]any{"id": id}) })
	// 通过管理预览读取同一次返回中的两种版本；只查独占部署，避免依赖其他测试数据。
	preview := func() map[string]any {
		t.Helper()
		for _, row := range listField(h.ok("GET", "/price/deployments", admin, nil).json(), "deployments") {
			if row["id"] == id {
				return row
			}
		}
		t.Fatal("独占部署未出现在价格比较中")
		return nil
	}
	// 构造与浏览器相同的审核请求，不在调用中重新取版本，便于覆盖旧窗口和真正并发场景。
	body := func(p map[string]any, status string) map[string]any {
		return map[string]any{"id": id, "version": p["version"], "reference_version": p["official_reference"].(map[string]any)["revision"], "status": status, "source_url": "https://provider.example/pricing", "note": "Synthetic reference review"}
	}
	p0 := preview()
	missing := body(p0, "conflict")
	delete(missing, "reference_version")
	if r := h.do("POST", "/price/deployments/reference", admin, missing); r.status != 400 {
		t.Fatalf("缺核验版本应为400: %s", r.describe())
	}
	h.ok("POST", "/price/deployments/reference", admin, body(p0, "conflict"))
	if r := h.do("POST", "/price/deployments/reference", admin, body(p0, "cleared")); r.status != 409 {
		t.Fatalf("旧清除覆盖了新冲突: %s", r.describe())
	}
	p1 := preview()
	r0, r1 := p0["official_reference"].(map[string]any), p1["official_reference"].(map[string]any)
	if r1["status"] != "conflict" || r0["revision"] == r1["revision"] || p0["version"] != p1["version"] {
		t.Fatalf("核验记录须有独立版本且旧清除不得改状态: before=%v after=%v", p0, p1)
	}
	h.ok("POST", "/price/deployments/reference", admin, body(p1, "cleared"))
	p2 := preview()
	if p2["official_reference"].(map[string]any)["status"] != "unverified" {
		t.Fatal("解除只能回到未核验，不能冒充官方认证")
	}
	// 两个客户端从同一屏幕快照同时提交，使用真实网络与单连接事务串行化；工作协程只报告结果，不调用 Fatal。
	raw, err := json.Marshal(body(p2, "conflict"))
	if err != nil {
		t.Fatal(err)
	}
	type result struct {
		status int
		err    error
	}
	results := make(chan result, 2)
	start := make(chan struct{})
	for range 2 {
		go func() {
			<-start
			req, e := http.NewRequestWithContext(t.Context(), "POST", h.server.URL+"/price/deployments/reference", bytes.NewReader(raw))
			if e != nil {
				results <- result{err: e}
				return
			}
			req.Header.Set("Authorization", "Bearer "+admin)
			req.Header.Set("Content-Type", "application/json")
			client := *h.server.Client()
			client.Timeout = 10 * time.Second
			response, e := client.Do(req)
			if e != nil {
				results <- result{err: e}
				return
			}
			response.Body.Close()
			results <- result{status: response.StatusCode}
		}()
	}
	close(start)
	statuses := map[int]int{}
	for range 2 {
		result := <-results
		if result.err != nil {
			t.Fatalf("并发核验请求失败或连接池死锁: %v", result.err)
		}
		statuses[result.status]++
	}
	if statuses[200] != 1 || statuses[409] != 1 {
		t.Fatalf("同版本并发必须仅一笔成功: %v", statuses)
	}
	p3 := preview()
	if p3["official_reference"].(map[string]any)["status"] != "conflict" {
		t.Fatal("并发成功记录没有保留冲突")
	}
	history := listField(h.ok("GET", "/price/deployments/history?deployment_id="+id, admin, nil).json(), "items")
	if len(history) != 3 {
		t.Fatalf("仅三次成功审核可以追加历史，实际%d: %v", len(history), history)
	}
	var saved string
	if err = h.store.DB.QueryRowContext(t.Context(), `SELECT value_json FROM proxy_config WHERE namespace='deployment_price_reference' AND key=$1`, id).Scan(&saved); err != nil {
		t.Fatal(err)
	}
	var persisted map[string]any
	if err = json.Unmarshal([]byte(saved), &persisted); err != nil {
		t.Fatal(err)
	}
	if _, exists := persisted["revision"]; exists {
		t.Fatal("派生版本写入记录本体会递归改变摘要")
	}
	// 更换计价基准只隐藏旧状态，仍须暴露实际存储版本，防止再次形成可覆盖旧记录的空版本。
	persisted["base_model"] = "other-reference-base"
	changed, err := json.Marshal(persisted)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = h.store.DB.ExecContext(t.Context(), `UPDATE proxy_config SET value_json=$1 WHERE namespace='deployment_price_reference' AND key=$2`, string(changed), id); err != nil {
		t.Fatal(err)
	}
	p4 := preview()
	r4 := p4["official_reference"].(map[string]any)
	// 基准变更后由新guard重新计算当前未知型号，不沿用旧记录状态；CAS仍绑定原文。
	if r4["status"] != "unknown" || r4["revision"] == r0["revision"] || r4["revision"] == p3["official_reference"].(map[string]any)["revision"] {
		t.Fatalf("不同基准的记录未保留真实修订: %v", r4)
	}
	if r := h.do("POST", "/price/deployments/reference", admin, body(p3, "cleared")); r.status != 409 {
		t.Fatalf("旧基准窗口不应覆盖新原文: %s", r.describe())
	}
}
