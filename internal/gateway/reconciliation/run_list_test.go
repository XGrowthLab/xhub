package reconciliation

import (
	"context"
	"encoding/base64"
	"strings"
	"testing"
)

// TestRunsPagination 验证纳秒与同时间ID排序、游标来源绑定、新批次插入稳定性及无证据摘要；内存夹具自动清理。
func TestRunsPagination(t *testing.T) {
	m := memoryStore{}
	s := &Service{Store: m}
	for _, run := range []Run{
		{ID: "a", SourceID: "one", CreatedAt: "2026-12-02T00:00:00Z", Findings: []Finding{{ID: "secret-evidence"}}},
		{ID: "b", SourceID: "one", CreatedAt: "2026-12-02T00:00:00.000000001Z"},
		{ID: "c", SourceID: "one", CreatedAt: "2026-12-02T00:00:00.000000001Z"},
		{ID: "d", SourceID: "two", CreatedAt: "2026-12-02T00:00:01Z"},
	} {
		body, _ := encode(run)
		_ = m.PutKV(runKind, run.ID, body)
	}
	page, err := s.RunsPage(t.Context(), "one", "", 2)
	if err != nil || len(page.Data) != 2 || page.Data[0].ID != "c" || page.Data[1].ID != "b" || page.NextCursor == "" {
		t.Fatal("第一页排序/游标错误", page, err)
	}
	body, _ := encode(Run{ID: "new", SourceID: "one", CreatedAt: "2026-12-02T00:00:02Z"})
	_ = m.PutKV(runKind, "new", body)
	tail, err := s.RunsPage(t.Context(), "one", page.NextCursor, 2)
	if err != nil || len(tail.Data) != 1 || tail.Data[0].ID != "a" || len(tail.Data[0].Findings) != 0 || tail.NextCursor != "" {
		t.Fatal("插入后翻页遗漏或重复", tail, err)
	}
	if _, err = s.RunsPage(t.Context(), "two", page.NextCursor, 2); err == nil {
		t.Fatal("跨来源游标不应有效")
	}
	all, err := s.Runs("")
	if err != nil || len(all) != 5 || all[0].ID != "new" {
		t.Fatal("兼容全来源第一页", all, err)
	}
	for _, value := range []string{"bad", base64.RawURLEncoding.EncodeToString([]byte(`{"version":1,"source":"one","created_at":"bad","id":"a"}`)), base64.RawURLEncoding.EncodeToString([]byte(`{"version":2,"source":"one","created_at":"2026-12-02T00:00:00Z","id":"a"}`))} {
		if _, err = s.RunsPage(t.Context(), "one", value, 1); err == nil {
			t.Fatal("非法游标未拒绝")
		}
	}
	for _, limit := range []int{-1, 101} {
		if _, err = s.RunsPage(t.Context(), "one", "", limit); err == nil {
			t.Fatal("非法页大小未拒绝")
		}
	}
}

// TestRunCursorBoundaries 验证时间偏移转换与严格游标解码；不触及外部资源或持久化。
func TestRunCursorBoundaries(t *testing.T) {
	order, err := runOrderKey("2026-12-02T08:00:00.1+08:00")
	if err != nil || order != "2026-12-02T00:00:00.100000000Z" {
		t.Fatal(order, err)
	}
	for _, raw := range []string{`{}`, `{"version":1,"source":"s","created_at":"2026-12-02T00:00:00Z","id":"a","other":1}`, `{"version":1,"source":"s","created_at":"2026-12-02T00:00:00Z","id":"a"} {}`} {
		if _, err := parseRunCursor("s", base64.RawURLEncoding.EncodeToString([]byte(raw))); err == nil {
			t.Fatal("游标边界未校验", raw)
		}
	}
	if _, err := parseRunCursor("s", strings.Repeat("x", 2049)); err == nil {
		t.Fatal("超长游标未拒绝")
	}
	if _, err := (&Service{Store: memoryStore{}}).RunsPage(t.Context(), strings.Repeat("s", 513), "", 1); err == nil {
		t.Fatal("超长来源未拒绝")
	}
}

// missingSummaryStore 只实现旧存储接口，验证列表不得偷偷退回全量证据读取。
type missingSummaryStore struct{ Store }

// TestRunsMissingProjection 验证存储未提供摘要能力时明确失败，而不是使用无界 ListKV；无需清理。
func TestRunsMissingProjection(t *testing.T) {
	s := &Service{Store: missingSummaryStore{memoryStore{}}}
	if _, err := s.RunsPage(context.Background(), "s", "", 50); err == nil {
		t.Fatal("缺摘要能力却读取成功")
	}
}
