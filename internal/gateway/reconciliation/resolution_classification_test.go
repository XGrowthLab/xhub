package reconciliation

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// zeroFailureFinding 构造有完整终态且双方无费用的失败证据，供纯函数测试独立修改边界字段。
// 返回新对象及独立用量映射，不访问数据库、不涉及真实请求，测试结束无需外部清理。
func zeroFailureFinding() Finding {
	return Finding{ID: "failure", Status: "unmatched_xhub", Model: "fixture-model", XHubAmount: "0", XHubRecord: &LocalRecord{AttemptID: "attempt", AttemptFinalized: true, AttemptState: "response_observed", StatusCode: 502, Amount: "0", Model: "fixture-model", Usage: map[string]any{"input_tokens": json.Number("0")}}}
}

// TestConfirmableFailure 验证零费用失败的可确认边界，已完成 4xx/5xx 可通过，未知费用、部分用量和冲突不能隐藏。
// 每例从独立冻结证据开始，仅调用纯函数；正负与微小用量、旧记录、缺失字段均覆盖，无外部清理。
func TestConfirmableFailure(t *testing.T) {
	cases := []struct {
		name   string
		change func(*Finding)
		want   bool
	}{
		{"zero_failure", func(*Finding) {}, true},
		{"400_boundary", func(f *Finding) { f.XHubRecord.StatusCode = 400 }, true},
		{"599_boundary", func(f *Finding) { f.XHubRecord.StatusCode = 599 }, true},
		{"zero_supplier", func(f *Finding) {
			f.Status, f.SupplierAmount, f.Difference = "amounts_equal", "0.0", "0e-9"
			f.SupplierRecord = map[string]any{"id": 1}
		}, true},
		{"local_absent", func(f *Finding) { f.XHubRecord = nil }, false},
		{"legacy_record", func(f *Finding) { f.XHubRecord.AttemptID = "" }, false},
		{"not_finalized", func(f *Finding) { f.XHubRecord.AttemptFinalized = false }, false},
		{"unknown_result", func(f *Finding) { f.XHubRecord.AttemptState = "dispatch_started" }, false},
		{"399_boundary", func(f *Finding) { f.XHubRecord.StatusCode = 399 }, false},
		{"600_boundary", func(f *Finding) { f.XHubRecord.StatusCode = 600 }, false},
		{"usage_reported", func(f *Finding) { f.XHubRecord.UsageReported = true }, false},
		{"positive_tokens", func(f *Finding) { f.XHubRecord.Usage["output_tokens"] = 1 }, false},
		{"tiny_usage", func(f *Finding) { f.XHubRecord.RawUsage = map[string]any{"image_tokens": "0.000000000001"} }, false},
		{"nested_usage", func(f *Finding) {
			f.XHubRecord.RawUsage = map[string]any{"cache_creation": map[string]any{"ephemeral_1h_input_tokens": 1}}
		}, false},
		{"negative_usage", func(f *Finding) { f.XHubRecord.Usage["input_tokens"] = -1 }, false},
		{"invalid_usage", func(f *Finding) { f.XHubRecord.Usage["input_tokens"] = "unknown" }, false},
		{"unknown_xhub_amount", func(f *Finding) { f.XHubAmount = "" }, false},
		{"positive_xhub_amount", func(f *Finding) { f.XHubAmount = "0.000001" }, false},
		{"conflicting_local_amount", func(f *Finding) { f.XHubRecord.Amount = "1" }, false},
		{"unknown_local_amount", func(f *Finding) { f.XHubRecord.Amount = "" }, false},
		{"positive_supplier_amount", func(f *Finding) { f.SupplierAmount = "0.00000001" }, false},
		{"invalid_supplier_amount", func(f *Finding) { f.SupplierAmount = "NaN" }, false},
		{"unknown_supplier_amount", func(f *Finding) { f.SupplierRecord = map[string]any{"id": 1} }, false},
		{"supplier_positive_usage", func(f *Finding) { f.SupplierAmount = "0"; f.SupplierRecord = map[string]any{"output_tokens": 1} }, false},
		{"supplier_invalid_usage", func(f *Finding) { f.SupplierAmount = "0"; f.SupplierRecord = map[string]any{"output_tokens": "bad"} }, false},
		{"supplier_zero_usage", func(f *Finding) {
			f.SupplierAmount = "0"
			f.SupplierRecord = map[string]any{"output_tokens": "0", "user_id": 7, "rate_multiplier": 1}
		}, true},
		{"ambiguous", func(f *Finding) { f.Status = "ambiguous" }, false},
		{"model_conflict", func(f *Finding) { f.Reasons = []string{"model_difference"} }, false},
		{"model_evidence_conflict", func(f *Finding) { f.Model = "other-model" }, false},
		{"duplicate_id", func(f *Finding) { f.Reasons = []string{"duplicate_request_id"} }, false},
		{"out_of_scope", func(f *Finding) { f.Reasons = []string{"out_of_scope"} }, false},
		{"unknown_amount_reason", func(f *Finding) { f.Reasons = []string{"missing_amount"} }, false},
		{"nonzero_difference", func(f *Finding) { f.Difference = "0.000001" }, false},
		{"invalid_difference", func(f *Finding) { f.Difference = "bad" }, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			finding := zeroFailureFinding()
			tc.change(&finding)
			if got := confirmableFailure(finding); got != tc.want {
				t.Fatalf("失败确认边界 %s 应为 %v，实际 %v", tc.name, tc.want, got)
			}
		})
	}
}

// TestZeroUsage 验证使用量递归检查支持真实 JSON 数字和零分桶，拒绝非法类型、负数及部分输出。
// 输入均在内存，不读取外部服务；测试没有持久化副作用或清理需求。
func TestZeroUsage(t *testing.T) {
	for _, tc := range []struct {
		value map[string]any
		want  bool
	}{
		{nil, true},
		{map[string]any{"tokens": int64(0), "output_tokens": float64(0), "input_tokens": "0.00", "cache_creation": map[string]any{"cache_tokens": json.Number("0")}}, true},
		{map[string]any{"tokens": nil}, false},
		{map[string]any{"tokens": true}, false},
		{map[string]any{"tokens": []any{0}}, false},
		{map[string]any{"tokens": int64(1)}, false},
		{map[string]any{"tokens": "Infinity"}, false},
		{map[string]any{"cache_creation": map[string]any{"tokens": -1}}, false},
	} {
		if got := zeroUsage(tc.value); got != tc.want {
			t.Fatalf("用量 %+v 应为 %v，实际 %v", tc.value, tc.want, got)
		}
	}
}

// TestZeroSupplierUsage 验证两家冻结供应商计量字段的零、正、非法及嵌套边界，身份和费率不能被当成消耗。
// 用固定字段表覆盖 evidence 当前保留的数量，不修改原始记录，测试仅在内存执行无需清理。
func TestZeroSupplierUsage(t *testing.T) {
	for _, schema := range []struct {
		name, scalars, buckets string
	}{
		{"record", "input_tokens output_tokens prompt_tokens completion_tokens cache_read_tokens cache_creation_tokens cache_creation_5m_tokens cache_creation_1h_tokens cache_creation_30m_tokens cache_creation_12h_tokens image_count image_input_tokens image_output_tokens image_tokens audio_tokens audio_input_tokens audio_output_tokens", "prompt_tokens_details completion_tokens_details cache_write_tokens_details cache_creation"},
		{"other", "cache_tokens cache_creation_tokens cache_creation_tokens_5m cache_creation_tokens_1h cache_creation_tokens_30m cache_creation_tokens_12h image_count image_input_tokens image_output_tokens image_tokens audio_tokens audio_input_tokens audio_output_tokens", "billing_tokens prompt_tokens_details completion_tokens_details cache_write_tokens_details"},
	} {
		for _, key := range append(strings.Fields(schema.scalars), strings.Fields(schema.buckets)...) {
			t.Run(schema.name+"/"+key, func(t *testing.T) {
				for _, value := range []any{"0", "0.001", "unknown", -1, nil} {
					field := value
					if contains(strings.Fields(schema.buckets), key) {
						field = map[string]any{"fixture_tokens": value}
					}
					row := map[string]any{key: field}
					if schema.name == "other" {
						row = map[string]any{"other": row}
					}
					if got, want := zeroSupplierUsage(row), value == "0"; got != want {
						t.Fatalf("供应商计量 %s.%s=%v 应为 %v，实际 %v", schema.name, key, value, want, got)
					}
				}
			})
		}
	}
	for _, tc := range []struct {
		row  map[string]any
		want bool
	}{
		{nil, true},
		{map[string]any{"id": 99, "user_id": 7, "token_id": 3, "created_at": 1234, "input_cost": 1, "actual_cost": 1, "rate_multiplier": 2, "other": map[string]any{"model_ratio": 2, "group_ratio": 3, "model_price": 4, "fixed_price": 5}}, true},
		{map[string]any{"other": map[string]any{}}, true},
		{map[string]any{"other": nil}, false},
		{map[string]any{"other": "broken"}, false},
		{map[string]any{"input_tokens": map[string]any{}}, false},
		{map[string]any{"prompt_tokens_details": "0"}, false},
		{map[string]any{"other": map[string]any{"billing_tokens": nil}}, false},
	} {
		if got := zeroSupplierUsage(tc.row); got != tc.want {
			t.Fatalf("供应商计量类型或白名单不正确：%+v，应为%v，实际%v", tc.row, tc.want, got)
		}
	}
}

// TestResolutionClassification 验证两类确认、差额分类及原因白名单，旧客户端空分类兼容，重开不会继承隐藏标签。
// 所有事件由可信管理员和固定时刻生成；非法分类、理由和证据不生成事件，原冻结数据保持不变。
func TestResolutionClassification(t *testing.T) {
	failureFinding := zeroFailureFinding()
	direct := Finding{ID: "direct", Status: "unmatched_supplier", SupplierAmount: "0.1"}
	run := Run{ID: "run", Findings: []Finding{failureFinding, direct}}
	actor := ResolutionActor{ID: "admin", Kind: "session"}
	input := ResolutionInput{FindingID: failureFinding.ID, Action: "confirm_failure", Reason: "Verified failed response in gateway log", Cause: "insufficient_balance"}
	first, err := prepareResolution(run, nil, input, actor, time.Now())
	if err != nil || first.Category != "request_failed" || first.Cause != "insufficient_balance" || first.State != "accepted" {
		t.Fatalf("失败确认应保存结构化根因: %+v %v", first, err)
	}
	input.Action, input.Cause, input.ExpectedRevision = "reopen", "", 1
	second, err := prepareResolution(run, &first, input, actor, time.Now())
	if err != nil || second.State != "open" || second.Category != "" || second.Cause != "" {
		t.Fatalf("重开必须清空本次分类且保留历史: %+v %v", second, err)
	}
	for _, cause := range []string{"", "insufficient_balance", "service_unavailable", "rate_limited", "authentication", "invalid_request", "content_policy", "network_error", "unknown"} {
		category, gotCause, err := resolutionClassification(failureFinding, ResolutionInput{Action: "confirm_failure", Cause: cause, Category: "request_failed"})
		if err != nil || category != "request_failed" || gotCause == "" {
			t.Fatalf("受支持失败原因 %q 没有保存: %s %s %v", cause, category, gotCause, err)
		}
	}
	for _, category := range []string{"", "price_configuration", "price_rule", "usage", "rounding", "other"} {
		got, cause, err := resolutionClassification(direct, ResolutionInput{Action: "accept_difference", Category: category})
		if err != nil || got != category || cause != "" {
			t.Fatalf("差额分类 %q 不兼容: %s %s %v", category, got, cause, err)
		}
	}
	category, cause, err := resolutionClassification(direct, ResolutionInput{Action: "confirm_direct_call"})
	if err != nil || category != "direct_upstream" || cause != "" {
		t.Fatalf("直连确认分类错误: %s %s %v", category, cause, err)
	}
	for _, tc := range []struct {
		finding Finding
		input   ResolutionInput
	}{
		{failureFinding, ResolutionInput{Action: "confirm_failure", Category: "direct_upstream"}},
		{failureFinding, ResolutionInput{Action: "confirm_failure", Cause: "made_up"}},
		{direct, ResolutionInput{Action: "confirm_failure"}},
		{failureFinding, ResolutionInput{Action: "confirm_direct_call"}},
		{direct, ResolutionInput{Action: "confirm_direct_call", Cause: "unknown"}},
		{direct, ResolutionInput{Action: "confirm_direct_call", Category: "other"}},
		{direct, ResolutionInput{Action: "accept_difference", Category: "request_failed"}},
		{direct, ResolutionInput{Action: "accept_difference", Category: "wrong"}},
		{direct, ResolutionInput{Action: "accept_difference", Cause: "unknown"}},
		{direct, ResolutionInput{Action: "reopen", Category: "direct_upstream"}},
		{direct, ResolutionInput{Action: "waiting_supplier", Category: "price_rule"}},
		{direct, ResolutionInput{Action: "unknown"}},
	} {
		if _, _, err := resolutionClassification(tc.finding, tc.input); err == nil {
			t.Fatalf("非法分类应拒绝: %+v", tc.input)
		}
	}
	for _, amount := range []string{"", "NaN", "-1"} {
		direct.SupplierAmount = amount
		if _, _, err := resolutionClassification(direct, ResolutionInput{Action: "confirm_direct_call"}); err == nil {
			t.Fatalf("直连账单金额 %q 不能确认", amount)
		}
	}
	direct.SupplierAmount, direct.XHubAmount = "0", "0"
	if _, _, err := resolutionClassification(direct, ResolutionInput{Action: "confirm_direct_call"}); err == nil {
		t.Fatal("已有本地金额不能确认直连")
	}
	direct.XHubAmount, direct.XHubRecord = "", &LocalRecord{}
	if _, _, err := resolutionClassification(direct, ResolutionInput{Action: "confirm_direct_call"}); err == nil {
		t.Fatal("已有本地尝试证据不能确认直连")
	}
}

// TestReopenAutomaticFailure 验证尚无人工历史的自动失败可以直接重开，采集缺口与重复重开仍被拒绝。
// 使用完整零费用终态和不同采集覆盖，不访问外部服务；首条 open 事件不继承分类，也不改原账。
func TestReopenAutomaticFailure(t *testing.T) {
	actor := ResolutionActor{ID: "admin", Kind: "session"}
	for _, tc := range []struct {
		complete bool
		supplier string
		want     bool
	}{{true, "", true}, {false, "0", true}, {false, "", false}} {
		finding := zeroFailureFinding()
		finding.SupplierAmount = tc.supplier
		run := Run{ID: "run", CollectionComplete: tc.complete, Findings: []Finding{finding}}
		input := ResolutionInput{FindingID: finding.ID, Action: "reopen", Reason: "Need another review of the failed request"}
		first, err := prepareResolution(run, nil, input, actor, time.Now())
		if (err == nil) != tc.want {
			t.Fatalf("自动失败初次重开边界错误 complete=%v supplier=%q: %+v %v", tc.complete, tc.supplier, first, err)
		}
		if !tc.want {
			continue
		}
		if first.Revision != 1 || first.State != "open" || first.Category != "" || first.Cause != "" {
			t.Fatalf("初次重开应保存首条无分类 open 事件：%+v", first)
		}
		input.ExpectedRevision = 1
		if _, err := prepareResolution(run, &first, input, actor, time.Now()); err == nil {
			t.Fatal("已打开的记录不应重复重开")
		}
	}
}
