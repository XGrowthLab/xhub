package usageattempt

import (
	"encoding/json"
	"testing"
)

// TestAttemptCanonicalPriceJSON 验证 JSONB 键重排/指数展开不改变快照字节，真实高精度差异仍可区分。
// 内存夹具覆盖数组、嵌套结构、空证据和非法数字，不访问数据库或修改原始证据。
func TestAttemptCanonicalPriceJSON(t *testing.T) {
	left := Record{ID: "attempt", PriceSource: json.RawMessage(`{"z":1e-6,"nested":[{"b":2,"a":1.00}],"precise":0.123456789012345678901234}`)}
	right := left
	right.PriceSource = json.RawMessage(`{"precise":0.123456789012345678901234,"nested":[{"a":1,"b":2.0}],"z":0.000001}`)
	a, err := json.Marshal(left)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(right)
	if err != nil {
		t.Fatal(err)
	}
	if string(a) != string(b) {
		t.Fatalf("相同价格JSON语义应有相同快照:\n%s\n%s", a, b)
	}
	right.PriceSource = json.RawMessage(`{"z":1e-6,"nested":[{"a":1,"b":2}],"precise":0.123456789012345678901235}`)
	b, err = json.Marshal(right)
	if err != nil || string(a) == string(b) {
		t.Fatal("高精度真实差异不得被舍入合并")
	}
	for _, bad := range []string{`{`, `{} {}`, `{"number":1e99999}`} {
		if _, err = json.Marshal(Record{PriceSnapshot: json.RawMessage(bad)}); err == nil {
			t.Fatalf("非法证据应失败: %s", bad)
		}
	}
	if _, err = json.Marshal(Record{}); err != nil {
		t.Fatal("空历史记录应兼容", err)
	}
	first, err := canonicalEvidence(json.RawMessage(`{"id":9007199254740992,"number":1e308}`))
	if err != nil {
		t.Fatal(err)
	}
	replayed, err := canonicalEvidence(first)
	if err != nil || string(first) != string(replayed) {
		t.Fatal("展开后的大数必须仍可幂等读取", err)
	}
	second, err := canonicalEvidence(json.RawMessage(`{"id":9007199254740993,"number":1e308}`))
	if err != nil || string(first) == string(second) {
		t.Fatal("不能合并超过2^53的不同数字")
	}
}
