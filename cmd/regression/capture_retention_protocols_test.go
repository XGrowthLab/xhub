package regression

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestCaptureRetentionProtocols 在 t 的独立网关、上游和 PostgreSQL 中覆盖三种协议的标准与透传入口、JSON 和 SSE。
// 真实写入、计费后模拟 31 天经过，两批清理再重试，逐行校验原有用量和五级余额。所有资源随子测试清理。
func TestCaptureRetentionProtocols(t *testing.T) {
	for _, tc := range []struct{ source, protocol, standard, bypass string }{
		{"chat", "openai-chat", "/v1/chat/completions", "/bypass/openai/v1/chat/completions"},
		{"responses", "openai-responses", "/v1/responses", "/bypass/openai/v1/responses"},
		{"messages", "anthropic-messages", "/v1/messages", "/bypass/anthropic/v1/messages"},
	} {
		t.Run(tc.source, func(t *testing.T) {
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var in struct {
					Stream bool `json:"stream"`
					Input  any  `json:"input"`
				}
				if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
					t.Errorf("无法解析真实出站正文：%v", err)
					w.WriteHeader(400)
					return
				}
				if in.Stream {
					w.Header().Set("Content-Type", "text/event-stream")
				} else {
					w.Header().Set("Content-Type", "application/json")
				}
				wire := hardBudgetCacheReply(tc.source, "equal", in.Stream)
				// 第四次调用是透传 SSE。拆分完成事件并附加模拟文件，对照真实客户端原件与脱敏后的数据库记录。
				if tc.source == "responses" && in.Stream && in.Input == "Retention sample 4." {
					wire = strings.Replace(wire, "\"response\":{\"id\":\"resp_terminal\",\"object\"", "\r\ndata: \"response\":{\"file_data\":\"INLINE_MARKER\",\"id\":\"resp_terminal\",\"object\"", 1)
				}
				_, _ = io.WriteString(w, wire)
			}))
			t.Cleanup(up.Close)
			dep := hardBudgetDeployment("retention-" + tc.source)
			dep.LiteLLMParams["api_base"] = up.URL
			dep.LiteLLMParams["cache_read_input_token_cost"] = 0.5e-6
			dep.LiteLLMParams["cache_creation_input_token_cost"] = 3e-6
			dep.ModelInfo["transport"] = "bypass_" + strings.ReplaceAll(tc.protocol, "-", "_")
			dep.ModelInfo["endpoint_types"] = []string{"chat", "responses", "messages", "bypass:" + tc.protocol}
			h := newHarness(t, dep)
			owner := h.openScope(t, h.adminSession(), "capture-"+tc.source)
			h.ok(http.MethodPut, "/account/log-capture", owner.session, map[string]any{"enabled": true})
			start := h.moneyOf(t, owner)
			var ids []string
			for _, path := range []string{tc.standard, tc.bypass} {
				for _, stream := range []bool{false, true} {
					marker := fmt.Sprintf("Retention sample %d.", len(ids)+1)
					body := chatRequest(dep.ModelName, marker)
					body["stream"] = stream
					if tc.source == "responses" {
						delete(body, "messages")
						body["input"] = marker
					}
					if tc.source == "messages" {
						body["max_tokens"] = 64
					}
					reply := h.ok(http.MethodPost, path, owner.key, body)
					h.flushSpend()
					id := reply.header("x-litellm-call-id")
					c, err := h.db.GetLogCapture(t.Context(), id, time.Now())
					if err != nil || c == nil || !strings.Contains(c.Request, marker) || !strings.Contains(c.Response, "TERMINAL_OK") {
						if err != nil || c == nil {
							t.Fatalf("入口 %s 流式 %v 未存入正文，错误 %v", path, stream, err)
						}
						t.Fatalf("入口 %s 流式 %v 请求匹配 %v 响应长 %d 输出匹配 %v 客户端完整 %v", path, stream, strings.Contains(c.Request, marker), len(c.Response), strings.Contains(c.Response, "TERMINAL_OK"), strings.Contains(reply.text(), "TERMINAL_OK"))
					}
					if tc.source == "responses" && path == tc.bypass && stream &&
						(!strings.Contains(reply.text(), "INLINE_MARKER") || strings.Contains(c.Response, "INLINE_MARKER") || !strings.Contains(c.Response, "file content omitted")) {
						t.Fatalf("跨行终态应保留客户端原件并仅在采集表省略附件，客户端原件 %v，已脱敏 %v", strings.Contains(reply.text(), "INLINE_MARKER"), strings.Contains(c.Response, "file content omitted"))
					}
					ids = append(ids, id)
				}
			}
			paid := h.moneyOf(t, owner)
			if !paid.grewBy(start, 4*(6*2e-6+2*8e-6+2*0.5e-6+2*3e-6)) {
				t.Fatalf("四次有效请求应逐层精确计费，起始 %+v，当前 %+v", start, paid)
			}
			// 比较隔离库内所有用量整行的有序摘要，覆盖价格快照、请求 ID、Token、归属和金额。
			digest := func() string {
				t.Helper()
				var count int
				var sum string
				err := h.store.DB.QueryRowContext(t.Context(), `SELECT count(*), md5(string_agg(to_jsonb(u)::text,',' ORDER BY request_id)) FROM usage_events u`).Scan(&count, &sum)
				if err != nil || count != len(ids) {
					t.Fatalf("预期每次调用恰好一笔用量，得到 %d，错误 %v", count, err)
				}
				return sum
			}
			original := digest()
			if _, err := h.store.DB.ExecContext(t.Context(), `UPDATE request_log_captures SET
				created_at=created_at-interval '744 hours',expires_at=expires_at-interval '744 hours'`); err != nil {
				t.Fatal(err)
			}
			for _, remaining := range []int64{4, 1, 0} {
				want := min(3, int(remaining))
				var due, used, counter int64
				var at time.Time
				err := h.store.DB.QueryRowContext(t.Context(), `SELECT transaction_timestamp(), count(*), coalesce(sum(size_bytes),0),
					(SELECT size_bytes FROM request_log_capture_quotas WHERE scope='global')
					FROM request_log_captures WHERE expires_at<=transaction_timestamp()`).Scan(&at, &due, &used, &counter)
				if err != nil || due != remaining || used != counter {
					t.Fatalf("预期 %d 份到期正文，实际 %d，正文与计数 %d / %d，错误 %v", remaining, due, used, counter, err)
				}
				if n, err := h.db.PurgeExpiredLogCaptures(t.Context(), at, 3); err != nil || n != want {
					t.Fatalf("实际回收 %d，预期 %d，错误 %v", n, want, err)
				}
			}
			if digest() != original || !h.moneyOf(t, owner).same(paid) {
				t.Fatal("分批重试后用量或五级花费发生变化")
			}
		})
	}
}
