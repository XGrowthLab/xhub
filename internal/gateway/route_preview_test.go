package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/config"
	"github.com/sunqirui1987/xhub/internal/router"
)

// TestRoutePreviewCooldownResponse 核对预览接口的冷却候选、权重和首次回退字段；参数 t 为测试上下文。
// 使用隔离网关与 Redis 测试旧冷却、健康回退、非法请求。无上游依赖，结束关闭网关并回收进程和库。
func TestRoutePreviewCooldownResponse(t *testing.T) {
	cfg, store, db := testGatewayStores(t)
	cfg.GeneralSettings.RedisURL = browserPrivateRedis(t)
	cfg.GeneralSettings.StoreModelInDB = false
	cfg.ModelList = []config.ModelEntry{}
	for _, item := range []struct{ model, id string }{{"solo", "solo-a"}, {"main", "main-a"}, {"main", "main-b"}, {"backup", "backup-a"}} {
		cfg.ModelList = append(cfg.ModelList, config.ModelEntry{
			ModelName: item.model,
			LiteLLMParams: map[string]any{
				"model": item.id, "deployment_id": item.id, "custom_llm_provider": "custom", "api_key": "fixture",
				"api_base": "http://127.0.0.1:1",
			},
			ModelInfo: map[string]any{"transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}},
		})
	}
	gw := New(cfg, store, db)
	if gw.Live == nil {
		t.Fatal("预览测试未连接私有 Redis")
	}
	t.Cleanup(func() { _ = gw.Live.Close() })
	server := httptest.NewServer(gw.Handler())
	t.Cleanup(server.Close)
	admin := loginAdmin(t, server.URL, db)
	for _, dep := range cfg.ModelList {
		if dep.ModelName != "backup" {
			if err := gw.Live.RecordFailure(router.CooldownID(dep), 1, time.Minute); err != nil {
				t.Fatal(err)
			}
		}
	}

	draft := router.BuiltinDocument()
	draft["fallbacks"] = []map[string][]string{{"main": {"backup"}}}
	path := "/route_template/preview"
	for _, tc := range []struct {
		model, endpoint, wantFallback string
		wantStatus                    int
		wantRows                      int
	}{
		{"solo", "chat", "", http.StatusOK, 1},
		{"main", "bypass:openai-chat", "backup", http.StatusOK, 2},
		{"main", "unknown", "", http.StatusBadRequest, 0},
	} {
		body, err := json.Marshal(map[string]any{"model_name": tc.model, "endpoint_id": tc.endpoint, "body": draft})
		if err != nil {
			t.Fatal(err)
		}
		status, raw := authed(t, server.URL, admin, http.MethodPost, path, body)
		if status != tc.wantStatus {
			t.Fatalf("预览 %s/%s 返回 %d，预期 %d: %s", tc.model, tc.endpoint, status, tc.wantStatus, raw)
		}
		if status != http.StatusOK {
			continue
		}
		var result struct {
			Data     []previewDeployment `json:"data"`
			Fallback string              `json:"initial_fallback_model"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		if len(result.Data) != tc.wantRows || result.Fallback != tc.wantFallback {
			t.Fatalf("预览行数或首发回退错误: %s", raw)
		}
		for _, row := range result.Data {
			if tc.wantFallback == "" {
				if row.Reason != "" || !row.CooldownBypassed || row.Share == nil || *row.Share != 1 {
					t.Fatalf("唯一候选必须可发出且份额为 100%%: %s", raw)
				}
			} else if row.Reason != "deployment is cooling down" || row.CooldownBypassed {
				t.Fatalf("健康回退优先时原部署应保持冷却: %s", raw)
			}
		}
	}
}
