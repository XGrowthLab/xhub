package reconciliation

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestParseReportedVersion 验证两平台公开版本的正常、边界和错误响应；使用合成 JSON，无网络与持久数据。
// 仅有界版本串可展示，错误包络、HTML、字段缺失及开发代号不能被宣称为已识别正式版本。
func TestParseReportedVersion(t *testing.T) {
	for _, tc := range []struct{ name, platform, raw, want string }{
		{"newapi_rc", "newapi", `{"success":true,"data":{"version":"v1.0.0-rc.52"}}`, "v1.0.0-rc.52"},
		{"sub2api_release", "sub2api", `{"code":0,"data":{"version":"0.2.27"}}`, "0.2.27"},
		{"build_suffix", "sub2api", `{"code":0,"data":{"version":"v0.2.27+build.3"}}`, "v0.2.27+build.3"},
		{"unknown_platform", "other", `{"success":true,"data":{"version":"1.0.0"}}`, ""},
		{"failed_newapi", "newapi", `{"success":false,"data":{"version":"1.0.0"}}`, ""},
		{"failed_sub2api", "sub2api", `{"code":500,"data":{"version":"1.0.0"}}`, ""},
		{"missing_success", "newapi", `{"data":{"version":"1.0.0"}}`, ""},
		{"missing_code", "sub2api", `{"data":{"version":"1.0.0"}}`, ""},
		{"missing_version", "sub2api", `{"code":0,"data":{}}`, ""},
		{"numeric_version", "sub2api", `{"code":0,"data":{"version":123}}`, ""},
		{"development", "newapi", `{"success":true,"data":{"version":"dev"}}`, ""},
		{"html", "newapi", `<html>Login</html>`, ""},
		{"text_in_version", "newapi", `{"success":true,"data":{"version":"1.0.0 private-text"}}`, ""},
		{"oversized_version", "newapi", `{"success":true,"data":{"version":"1.0.0+` + strings.Repeat("x", 80) + `"}}`, ""},
		{"leading_zero", "newapi", `{"success":true,"data":{"version":"01.0.0"}}`, ""},
		{"trailing_json", "sub2api", `{"code":0,"data":{"version":"1.0.0"}} {}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseReportedVersion(tc.platform, []byte(tc.raw)); got != tc.want {
				t.Fatalf("公开版本解析错误，期望 %q，实际 %q", tc.want, got)
			}
		})
	}
}

// TestVerifyReportedVersion 验证账单读取后可展示版本、版本不可读仍可采集，以及无授权不误报成功。
// 前置本地 HTTP 和内存来源；检查公开探测不携带授权、拒绝重定向、无配置写入，服务随用例关闭。
func TestVerifyReportedVersion(t *testing.T) {
	for _, platform := range []string{"newapi", "sub2api"} {
		for _, mode := range []string{"valid", "missing", "redirect", "oversized", "no_credential", "wrong_account"} {
			t.Run(platform+"/"+mode, func(t *testing.T) {
				var probeCalls atomic.Int32
				up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/api/status", "/api/v1/settings/public":
						probeCalls.Add(1)
						if r.Header.Get("Authorization") != "" {
							t.Error("公开版本探测不得携带账单凭据")
						}
						switch mode {
						case "missing":
							w.WriteHeader(http.StatusNotFound)
						case "redirect":
							w.Header().Set("Location", "/leak")
							w.WriteHeader(http.StatusFound)
						case "oversized":
							// 使用有效 JSON，保证移除响应上限后本测试会错误读到版本，而非仍因 JSON 损坏通过。
							_, _ = w.Write([]byte(`{"success":true,"code":0,"data":{"version":"v1.2.3"},"padding":"` + strings.Repeat("x", 1<<20) + `"}`))
						default:
							_, _ = w.Write([]byte(`{"success":true,"code":0,"data":{"version":"v1.2.3"}}`))
						}
					case "/api/log/self", "/api/v1/usage":
						if r.Header.Get("Authorization") != "Bearer version-test-access" {
							t.Error("账单接口必须使用已保存授权")
						}
						account := 7
						if mode == "wrong_account" {
							account = 9
						}
						_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "code": 0, "data": map[string]any{"items": []any{map[string]any{"user_id": account}}, "total": 1}})
					default:
						t.Error("不能请求未声明路径或跟随重定向", r.URL.Path)
						w.WriteHeader(http.StatusNotFound)
					}
				}))
				defer up.Close()
				svc := &Service{Store: memoryStore{}, Key: "version-test-master"}
				input := fixtureSource()
				input.Platform, input.BaseURL = platform, up.URL
				if mode != "no_credential" {
					input.Credential = "version-test-access"
				}
				src, err := svc.Save(t.Context(), "", input)
				if err != nil {
					t.Fatal(err)
				}
				_, before, _ := svc.Source(src.ID)
				beforeJSON, _ := json.Marshal(before)
				capability, err := svc.Verify(t.Context(), src.ID)
				if mode == "wrong_account" {
					requireAuthError(t, err, "scope_conflict")
					if probeCalls.Load() != 0 {
						t.Fatal("账号校验失败不继续探测版本")
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				if mode == "no_credential" {
					if capability.CanSync || probeCalls.Load() != 0 || !contains(capability.Limitations, "credential_required") {
						t.Fatal("无授权不能同步或发起公开探测", capability)
					}
				} else if !capability.CanSync || probeCalls.Load() != 1 {
					t.Fatal("版本探测不应破坏已成功的账单验证", capability)
				}
				if mode == "valid" {
					wantPath := "/api/status"
					if platform == "sub2api" {
						wantPath = "/api/v1/settings/public"
					}
					if capability.UpstreamVersion != "v1.2.3" || capability.UpstreamVersionSource != wantPath {
						t.Fatal("版本或固定来源路径丢失", capability)
					}
				} else if capability.UpstreamVersion != "" || capability.UpstreamVersionSource != "" {
					t.Fatal("不可识别版本不得输出", capability)
				}
				_, after, _ := svc.Source(src.ID)
				afterJSON, _ := json.Marshal(after)
				if string(beforeJSON) != string(afterJSON) {
					t.Fatal("版本探测不能改变来源、授权或用量契约")
				}
			})
		}
	}
}

// TestReportedVersionCancellation 验证可选版本查询服从请求取消；前置等待取消的本地 HTTP，结束关闭服务。
// 期望两个诊断字段均为空，不写入来源配置或发送授权。
func TestReportedVersionCancellation(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer up.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	svc := &Service{}
	version, path := svc.reportedVersion(ctx, Source{Platform: "newapi", BaseURL: up.URL})
	if version != "" || path != "" {
		t.Fatal("取消后的版本查询不应返回诊断内容")
	}
}

// versionTransport 将合成响应注入公开版本请求；参数为处理函数，返回 HTTP 响应或错误，不连接外部网络。
type versionTransport func(*http.Request) (*http.Response, error)

// RoundTrip 执行测试定义的请求断言并返回合成结果，供版本探测超时单测使用。
func (f versionTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

// TestReportedVersionOwnDeadline 验证调用方没有超时时，版本探测仍自行设置两秒上限。
// 前置内存传输器而非真实等待；检查请求 deadline 和返回值，测试没有进程、网络或持久数据需要清理。
func TestReportedVersionOwnDeadline(t *testing.T) {
	svc := &Service{Client: &http.Client{Transport: versionTransport(func(req *http.Request) (*http.Response, error) {
		deadline, ok := req.Context().Deadline()
		remaining := time.Until(deadline)
		if !ok || remaining <= 0 || remaining > 2*time.Second {
			t.Fatalf("可选探测必须有自己的两秒期限，实际存在=%v 剩余=%s", ok, remaining)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"success":true,"data":{"version":"1.2.3"}}`)), Header: make(http.Header)}, nil
	})}}
	version, path := svc.reportedVersion(context.Background(), Source{Platform: "newapi", BaseURL: "https://version.invalid"})
	if version != "1.2.3" || path != "/api/status" {
		t.Fatal("受限请求仍应返回有效版本")
	}
}
