package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation"
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/store"
)

// TestCommandValidation 验证默认参数、执行确认、批量上限和凭据来源约束；非法输入在访问数据库前失败，无外部清理需求。
func TestCommandValidation(t *testing.T) {
	for _, args := range [][]string{{"--limit=0"}, {"--limit=101"}, {"unexpected"}, {"--execute"}, {"--execute", "--restore"}, {"--after=a", "--run-id=b"}, {"--bad-flag"}} {
		if _, err := run(t.Context(), args, "postgres://fixture:private-password@127.0.0.1:1/none"); err == nil || strings.Contains(err.Error(), "private-password") {
			t.Fatal("非法参数未拒绝或凭据泄漏", args, err)
		}
	}
	if _, err := run(t.Context(), nil, ""); err == nil {
		t.Fatal("缺少环境连接串未拒绝")
	}
}

// TestCommandBoundedRewrite 使用真实隔离 PostgreSQL 验证默认预览不写、单条分批、游标、幂等压缩及停写确认后的还原。
// 预览和执行都只访问已有 schema；不借用生产凭据，连接及全部元数据由 Cleanup 回收。
func TestCommandBoundedRewrite(t *testing.T) {
	dsn := testsupport.Postgres(t, "reconciliation_compact_cli")
	st, err := store.Open(dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Engine.Close() })
	db, err := iam.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Engine.Close() })
	for _, id := range []string{"a", "b"} {
		body := `{"id":"` + id + `","source_id":"source","created_at":"2026-12-03T00:00:00Z","findings":[{"id":"finding","request_id":"client:original","supplier_amount":"0.00000000001","supplier_record":{"id":9}}]}`
		if err := st.PutKV("reconciliation_run", id, body); err != nil {
			t.Fatal(err)
		}
	}
	var original string
	if err := st.DB.QueryRow(`SELECT body FROM kv WHERE kind='reconciliation_run' AND id='a'`).Scan(&original); err != nil {
		t.Fatal(err)
	}
	raw, err := run(t.Context(), []string{"--limit=1"}, dsn)
	if err != nil {
		t.Fatal(string(raw), err)
	}
	var preview batchReport
	if json.Unmarshal(raw, &preview) != nil || len(preview.Results) != 1 || preview.Next != "a" || preview.Results[0].Executed {
		t.Fatal("默认预览错误", string(raw))
	}
	var after string
	_ = st.DB.QueryRow(`SELECT body FROM kv WHERE kind='reconciliation_run' AND id='a'`).Scan(&after)
	if after != original {
		t.Fatal("预览修改旧JSON")
	}
	raw, err = run(t.Context(), []string{"--execute", "--confirm-compatible-readers", "--limit=1"}, dsn)
	if err != nil {
		t.Fatal(string(raw), err)
	}
	var applied batchReport
	_ = json.Unmarshal(raw, &applied)
	if len(applied.Results) != 1 || !applied.Results[0].Executed || applied.Results[0].EvidenceSHA256 != preview.Results[0].EvidenceSHA256 {
		t.Fatal("执行未保持哈希", string(raw))
	}
	raw, err = run(t.Context(), []string{"--execute", "--confirm-compatible-readers", "--after=a", "--limit=1"}, dsn)
	if err != nil {
		t.Fatal(string(raw), err)
	}
	var second batchReport
	_ = json.Unmarshal(raw, &second)
	if len(second.Results) != 1 || second.Results[0].RunID != "b" || second.Results[0].NewBlockCount != 0 {
		t.Fatal("跨Run未复用证据", string(raw))
	}
	raw, err = run(t.Context(), []string{"--execute", "--restore", "--confirm-writers-stopped", "--run-id=a"}, dsn)
	if err != nil {
		t.Fatal(string(raw), err)
	}
	var restored batchReport
	_ = json.Unmarshal(raw, &restored)
	if len(restored.Results) != 1 || restored.Results[0].EvidenceSHA256 != preview.Results[0].EvidenceSHA256 {
		t.Fatal("还原改变证据", string(raw))
	}
	_ = st.DB.QueryRow(`SELECT body FROM kv WHERE kind='reconciliation_run' AND id='a'`).Scan(&after)
	if strings.Contains(after, "evidence_storage") || !strings.Contains(after, "client:original") {
		t.Fatal("还原不能供旧读取器使用")
	}
	if _, err := run(t.Context(), []string{"--run-id=missing"}, dsn); err == nil {
		t.Fatal("不存在的Run未报错")
	}
	// 审计约束失败只能回滚当前 Run；新增独有块的原子回滚由后台 HTTP regression 覆盖。
	if _, err := st.DB.Exec(`ALTER TABLE audit_logs ADD CONSTRAINT reject_storage_audit CHECK(action <> 'reconciliation.run.storage') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	if _, err := run(t.Context(), []string{"--execute", "--confirm-compatible-readers", "--run-id=a"}, dsn); err == nil {
		t.Fatal("审计失败却报告成功")
	}
	_ = st.DB.QueryRow(`SELECT body FROM kv WHERE kind='reconciliation_run' AND id='a'`).Scan(&after)
	if strings.Contains(after, "evidence_storage") {
		t.Fatal("失败事务改变原Run")
	}
}

// TestCommandRestorePrecisionFailure 验证新格式精确数值超出旧 float64 可表达范围时拒绝无损降级，原 compact 证据和哈希不变。
// 同时验证有界批次先成功后失败返回最后成功游标；真实 PostgreSQL 私有 schema 与所有连接自动清理。
func TestCommandRestorePrecisionFailure(t *testing.T) {
	dsn := testsupport.Postgres(t, "reconciliation_compact_restore")
	st, err := store.Open(dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Engine.Close() })
	db, err := iam.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	svc := reconciliation.Service{Store: st, Actor: reconciliation.ResolutionActor{ID: "restore-test", Kind: "system"}}
	for _, id := range []string{"a", "b"} {
		number := json.Number("42")
		if id == "b" {
			number = json.Number("9007199254740993")
		}
		run := reconciliation.Run{ID: id, SourceID: "source", CreatedAt: "2026-12-03T00:00:00Z", RecordCount: 1, Findings: []reconciliation.Finding{{ID: "finding", SupplierRecord: map[string]any{"exact": number}}}}
		if err := st.WithKVLock(t.Context(), "restore-fixture", func(tx store.KVStore) error {
			bound := svc
			bound.Store = tx
			_, err := bound.PersistRun(t.Context(), run)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	before, err := svc.GetRun("b")
	if err != nil {
		t.Fatal(err)
	}
	original, _ := json.Marshal(before)
	raw, err := run(t.Context(), []string{"--execute", "--restore", "--confirm-writers-stopped"}, dsn)
	if err == nil {
		t.Fatal("不能将精确证据静默舍入以支持旧二进制")
	}
	var report batchReport
	if json.Unmarshal(raw, &report) != nil || report.Next != "a" || len(report.Results) != 1 || !report.Results[0].Executed {
		t.Fatal("部分成功未保留可续跑游标", string(raw))
	}
	after, err := svc.GetRun("b")
	if err != nil {
		t.Fatal(err)
	}
	remaining, _ := json.Marshal(after)
	if string(original) != string(remaining) {
		t.Fatal("失败还原改变原证据")
	}
	var body string
	if err := st.DB.QueryRow(`SELECT body FROM kv WHERE kind='reconciliation_run' AND id='b'`).Scan(&body); err != nil || !strings.Contains(body, "evidence_storage") {
		t.Fatal("失败还原未回滚 compact 记录", err)
	}
}
