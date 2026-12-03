package regression

import (
	"context"
	"encoding/json"
	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestReconciliationJobsHTTP 验证真实路由登记、生命周期工作进程、数据面账单及持久化结果闭环。
// 采用独立 PostgreSQL schema、本地推理和账单服务；结束取消监听并等待任务停止，schema由harness清理。
func TestReconciliationJobsHTTP(t *testing.T) {
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Oneapi-Request-Id", "job-upstream")
		writeJSON(w, map[string]any{"id": "msg_job", "type": "message", "role": "assistant", "model": "fixture", "stop_reason": "end_turn", "content": []any{map[string]any{"type": "text", "text": "Hello."}}, "usage": map[string]any{"input_tokens": 10, "output_tokens": 2}})
	})
	h, owner, admin, _ := historyHarness(t, "messages", upstream)
	h.ok("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 2, "messages": []any{map[string]any{"role": "user", "content": "Verify queued billing."}}})
	h.flushSpend()
	now := time.Now().UTC()
	billing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/status" {
			writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
			return
		}
		if r.Header.Get("Authorization") != "Bearer fixture-pat" {
			w.WriteHeader(401)
			return
		}
		writeJSON(w, map[string]any{"request_id": "job-upstream", "user_id": 7, "token_id": 3, "type": 2, "created_at": now.Unix(), "model_name": "fixture", "quota": 7})
		_, _ = w.Write([]byte("\n"))
		writeJSON(w, map[string]any{"success": true, "data": map[string]any{"count": 1}})
	}))
	defer billing.Close()
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Queued source", "platform": "newapi", "base_url": billing.URL, "account_id": "7", "supplier_ids": []string{"history-credential"}, "upstream_key_ids": []string{"3"}, "timezone": "UTC", "credential": "fixture-pat"}).json()
	id := source["id"].(string)
	path := "/reconciliation/sources/" + id
	if h.ok("GET", path+"/schedule", admin, nil).json()["enabled"] != false {
		t.Fatal("同步计划必须默认关闭")
	}
	if reply := h.do("POST", path+"/jobs", owner.key, map[string]any{}); reply.status != 403 {
		t.Fatal("普通推理key不得创建采集任务")
	}
	day := now.Format("2006-01-02")
	response := h.do("POST", path+"/jobs", admin, map[string]any{"from": day, "to": day})
	if response.status != 202 {
		t.Fatalf("任务应立即202: %s", response.describe())
	}
	jobID := response.json()["id"].(string)
	repeated := h.do("POST", path+"/jobs", admin, map[string]any{"from": day, "to": day})
	if repeated.status != 202 || repeated.json()["id"] != jobID {
		t.Fatal("关闭页面/重复提交不应丢失或重复队列")
	}
	// 第二监听只用于启动真实维护生命周期；测试请求仍经harness已启动的同一服务处理器。
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan error, 1)
	go func() { stopped <- h.gw.RunContext(ctx, "127.0.0.1:0") }()
	defer func() {
		cancel()
		select {
		case <-stopped:
		case <-time.After(10 * time.Second):
			t.Error("服务退出后采集进程未停止")
		}
	}()
	var job map[string]any
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		job = h.ok("GET", "/reconciliation/jobs/"+jobID, admin, nil).json()
		if job["state"] == "succeeded" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if job["state"] != "succeeded" {
		t.Fatalf("后台采集未成功: %+v", job)
	}
	if _, ok := job["lease_token"]; ok {
		t.Fatal("任务响应不能泄漏租约")
	}
	run := h.ok("GET", "/reconciliation/runs/"+job["run_id"].(string), admin, nil).json()
	if run["collection_complete"] != true || run["matched_count"] != float64(1) {
		t.Fatalf("采集未关联真实推理账单: %+v", run)
	}
	period := h.ok("GET", path+"/period?granularity=day&date="+day, admin, nil).json()
	if period["coverage"] != "as_of" || period["run"].(map[string]any)["id"] != run["id"] || period["collected_at"] == nil {
		t.Fatalf("后台任务成功与账期指针必须同时可见: %+v", period)
	}
	if _, err := h.store.GetKV("reconciliation_job", jobID); err != nil {
		t.Fatal("任务应持久化", err)
	}
	plan := h.ok("PUT", path+"/schedule", admin, map[string]any{"enabled": true, "hour": 2, "lookback_days": 3}).json()
	if plan["enabled"] != true || plan["next_run"] == "" {
		t.Fatal("启用计划必须返回明确下次时间")
	}
	newer := h.ok("PUT", path+"/schedule", admin, map[string]any{"version": plan["version"], "enabled": true, "hour": 3, "lookback_days": 3}).json()
	stale := h.do("PUT", path+"/schedule", admin, map[string]any{"version": plan["version"], "enabled": false, "hour": 4, "lookback_days": 3})
	if stale.status != 409 || !strings.Contains(stale.text(), "reconciliation_schedule_changed") {
		t.Fatal("过期计划编辑必须返回稳定409", stale.describe())
	}
	if current := h.ok("GET", path+"/schedule", admin, nil).json(); current["version"] != newer["version"] || current["hour"] != float64(3) {
		t.Fatal("版本冲突覆盖了新计划", current)
	}
	h.ok("PUT", path+"/schedule", admin, map[string]any{"enabled": false, "hour": 2, "lookback_days": 3})
	if exported := h.ok("GET", "/reconciliation/runs/"+job["run_id"].(string)+"/export", admin, nil); strings.Contains(exported.text(), "fixture-pat") {
		t.Fatal("账单导出不得包含采集凭据")
	}
}

// TestReconciliationJobCancelHTTP 验证管理取消、范围变化、无授权和参数失败的接口契约；隔离库自动清理。
func TestReconciliationJobCancelHTTP(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "jobs-scope"})
	body := map[string]any{"name": "Cancel source", "platform": "newapi", "base_url": "https://example.invalid", "account_id": "7", "supplier_ids": []string{"jobs-scope"}, "timezone": "UTC", "credential": "fixture-pat"}
	source := h.ok("POST", "/reconciliation/sources", admin, body).json()
	path := "/reconciliation/sources/" + source["id"].(string)
	if reply := h.do("POST", path+"/jobs", admin, map[string]any{"from": "bad", "to": "bad"}); reply.status != 400 {
		t.Fatal("非法账期应失败")
	}
	response := h.do("POST", path+"/jobs", admin, map[string]any{"from": "2026-12-01", "to": "2026-12-01"})
	if response.status != 202 {
		t.Fatal(response.describe())
	}
	job := response.json()
	jobPath := "/reconciliation/jobs/" + job["id"].(string)
	if canceled := h.ok("POST", jobPath+"/cancel", admin, nil).json(); canceled["state"] != "canceled" {
		t.Fatal("取消未保存")
	}
	if reply := h.do("POST", jobPath+"/cancel", admin, nil); reply.status != 409 {
		t.Fatal("结束任务重复取消必须明确冲突")
	}
	delete(body, "credential")
	body["base_url"] = "https://changed.invalid"
	h.ok("PUT", path, admin, body)
	if reply := h.do("POST", path+"/jobs", admin, map[string]any{"from": "2026-12-01", "to": "2026-12-01"}); reply.status != 400 {
		t.Fatal("改源清空授权后不得入队")
	}
	if reply := h.do("PUT", path+"/schedule", admin, map[string]any{"enabled": true, "hour": 2, "lookback_days": 3}); reply.status != 400 {
		t.Fatal("无授权不得启用自动计划")
	}
}

// TestReconciliationJobPublicationHTTP 验证真实API取消/改范围/改名与锁外采集并发时，只允许有效任务发布。
// 所有子用例强制单连接PG，HTTP等待由通道控制，结束关闭服务器并自动删除schema。
func TestReconciliationJobPublicationHTTP(t *testing.T) {
	for _, scenario := range []string{"cancel", "scope", "metadata"} {
		t.Run(scenario, func(t *testing.T) {
			entered, release := make(chan struct{}), make(chan struct{})
			released := false
			billing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/status" {
					writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
					return
				}
				close(entered)
				<-release
				_, _ = w.Write([]byte("{\"success\":true,\"data\":{\"count\":0}}\n"))
			}))
			defer billing.Close()
			defer func() {
				if !released {
					close(release)
				}
			}()
			h := newHarness(t)
			h.store.DB.SetMaxOpenConns(1)
			admin := h.adminSession()
			h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "publication-fixture"})
			body := map[string]any{"name": "Publication", "platform": "newapi", "base_url": billing.URL, "account_id": "7", "supplier_ids": []string{"publication-fixture"}, "credential": "fixture-pat", "timezone": "UTC"}
			source := h.ok("POST", "/reconciliation/sources", admin, body).json()
			id := source["id"].(string)
			path := "/reconciliation/sources/" + id
			queued := h.do("POST", path+"/jobs", admin, map[string]any{"from": "2026-12-01", "to": "2026-12-01"})
			if queued.status != 202 {
				t.Fatal(queued.describe())
			}
			jobID := queued.json()["id"].(string)
			service := &reconciliation.Service{Store: h.store, Key: h.gw.Cfg.GeneralSettings.MasterKey, ReadLocal: func(context.Context, reconciliation.Source, time.Time, time.Time) ([]reconciliation.LocalRecord, error) {
				return nil, nil
			}}
			collector := &reconciliation.Collector{Service: service}
			finished := make(chan error, 1)
			go func() { finished <- collector.Process(t.Context(), jobID) }()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("采集没有进入锁外HTTP")
			}
			switch scenario {
			case "cancel":
				h.ok("POST", "/reconciliation/jobs/"+jobID+"/cancel", admin, nil)
			case "scope":
				body["account_id"] = "8"
				body["credential"] = "changed-pat"
				h.ok("PUT", path, admin, body)
			case "metadata":
				body["name"] = "Renamed"
				body["credential"] = "rotated-pat"
				h.ok("PUT", path, admin, body)
			}
			close(release)
			released = true
			select {
			case e := <-finished:
				if e != nil {
					t.Fatal(e)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("提交死锁，单连接事务不得重复借连接")
			}
			job := h.ok("GET", "/reconciliation/jobs/"+jobID, admin, nil).json()
			runs := h.ok("GET", "/reconciliation/runs?source_id="+id, admin, nil).json()["data"].([]any)
			if scenario == "metadata" {
				if job["state"] != "succeeded" || len(runs) != 1 {
					t.Fatal("改名/换token打断有效任务", job, len(runs))
				}
			} else {
				if len(runs) != 0 || job["run_id"] != nil {
					t.Fatal("取消或范围变更仍发布孤立Run", job, len(runs))
				}
				if scenario == "cancel" && job["state"] != "canceled" {
					t.Fatal(job)
				}
				if scenario == "scope" && (job["state"] != "failed" || job["last_error"] != "reconciliation_source_changed") {
					t.Fatal(job)
				}
			}
		})
	}
}

// TestReconciliationJobAtomicPublishRollbackHTTP 验证Run保存成功后任务写失败会整体回滚，重启领取后只发布一份证据。
// 真实单连接PG用临时CHECK模拟任务落库失败，移除约束后恢复；schema随harness删除。
func TestReconciliationJobAtomicPublishRollbackHTTP(t *testing.T) {
	billing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/status" {
			writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
			return
		}
		_, _ = w.Write([]byte("{\"success\":true,\"data\":{\"count\":0}}\n"))
	}))
	defer billing.Close()
	h := newHarness(t)
	h.store.DB.SetMaxOpenConns(1)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "atomic-job"})
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Atomic", "platform": "newapi", "base_url": billing.URL, "account_id": "7", "supplier_ids": []string{"atomic-job"}, "credential": "fixture-pat", "timezone": "UTC"}).json()
	id := source["id"].(string)
	queued := h.do("POST", "/reconciliation/sources/"+id+"/jobs", admin, map[string]any{"from": "2026-12-01", "to": "2026-12-01"})
	if queued.status != 202 {
		t.Fatal(queued.describe())
	}
	jobID := queued.json()["id"].(string)
	service := &reconciliation.Service{Store: h.store, Key: h.gw.Cfg.GeneralSettings.MasterKey, ReadLocal: func(context.Context, reconciliation.Source, time.Time, time.Time) ([]reconciliation.LocalRecord, error) {
		return nil, nil
	}}
	collector := &reconciliation.Collector{Service: service}
	if _, e := h.store.DB.Exec(`ALTER TABLE kv ADD CONSTRAINT reject_job_success CHECK (kind <> 'reconciliation_job' OR body::jsonb->>'state' <> 'succeeded') NOT VALID`); e != nil {
		t.Fatal(e)
	}
	if e := collector.Process(t.Context(), jobID); e == nil {
		t.Fatal("数据库拒绝任务成功状态却没有失败")
	}
	runs, e := service.Runs(id)
	if e != nil || len(runs) != 0 {
		t.Fatal("任务提交失败后Run没有回滚", len(runs), e)
	}
	row, e := h.store.GetKV("reconciliation_job", jobID)
	if e != nil || row["state"] != "running" {
		t.Fatal("失败事务修改了已持久化租约", row, e)
	}
	if _, e = h.store.DB.Exec(`ALTER TABLE kv DROP CONSTRAINT reject_job_success`); e != nil {
		t.Fatal(e)
	}
	row["lease_until"] = "2000-01-01T00:00:00Z"
	encoded, _ := json.Marshal(row)
	if e = h.store.PutKV("reconciliation_job", jobID, string(encoded)); e != nil {
		t.Fatal(e)
	}
	restarted := &reconciliation.Collector{Service: service}
	if e = restarted.Process(t.Context(), jobID); e != nil {
		t.Fatal(e)
	}
	job := h.ok("GET", "/reconciliation/jobs/"+jobID, admin, nil).json()
	runs, e = service.Runs(id)
	if e != nil || job["state"] != "succeeded" || len(runs) != 1 {
		t.Fatal("恢复后未原子发布一份证据", job, len(runs), e)
	}
}

// TestReconciliationSchedulePublicationHTTP 验证真实管理员编辑计划期间已出站任务继续提交，显式停用仍撤销。
// 单连接 PostgreSQL、阻塞账单 HTTP 和受控调度时钟覆盖持久化边界；结束释放请求并删除隔离 schema。
func TestReconciliationSchedulePublicationHTTP(t *testing.T) {
	for _, enabled := range []bool{true, false} {
		name := "disable"
		if enabled {
			name = "edit_enabled"
		}
		t.Run(name, func(t *testing.T) {
			entered, release := make(chan struct{}), make(chan struct{})
			billing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/status" {
					writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
					return
				}
				close(entered)
				<-release
				_, _ = w.Write([]byte("{\"success\":true,\"data\":{\"count\":0}}\n"))
			}))
			defer billing.Close()
			var once sync.Once
			defer once.Do(func() { close(release) })
			h := newHarness(t)
			h.store.DB.SetMaxOpenConns(1)
			admin := h.adminSession()
			h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "schedule-fixture"})
			source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Schedule", "platform": "newapi", "base_url": billing.URL, "account_id": "7", "supplier_ids": []string{"schedule-fixture"}, "credential": "fixture-pat", "timezone": "UTC"}).json()
			id := source["id"].(string)
			path := "/reconciliation/sources/" + id
			plan := h.ok("PUT", path+"/schedule", admin, map[string]any{"enabled": true, "hour": 2, "lookback_days": 3}).json()
			now, _ := time.Parse(time.RFC3339Nano, plan["next_run"].(string))
			svc := &reconciliation.Service{Store: h.store, Key: h.gw.Cfg.GeneralSettings.MasterKey, ReadLocal: func(context.Context, reconciliation.Source, time.Time, time.Time) ([]reconciliation.LocalRecord, error) {
				return nil, nil
			}}
			collector := &reconciliation.Collector{Service: svc, Now: func() time.Time { return now }}
			done := make(chan error, 1)
			go func() { done <- collector.Tick(t.Context()) }()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("定时采集没有出站")
			}
			h.ok("PUT", path+"/schedule", admin, map[string]any{"version": plan["version"], "enabled": enabled, "hour": 5, "lookback_days": 7})
			once.Do(func() { close(release) })
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("调度提交死锁")
			}
			jobs := h.ok("GET", "/reconciliation/jobs?source_id="+id, admin, nil).json()["data"].([]any)
			if len(jobs) != 1 {
				t.Fatal("定时窗口任务数异常", len(jobs))
			}
			job := jobs[0].(map[string]any)
			runs := h.ok("GET", "/reconciliation/runs?source_id="+id, admin, nil).json()["data"].([]any)
			if enabled {
				if job["state"] != "succeeded" || len(runs) != 1 {
					t.Fatal("启用计划编辑丢弃账单结果", job)
				}
			} else if job["state"] != "canceled" || len(runs) != 0 {
				t.Fatal("停用计划仍发布新账单", job)
			}
		})
	}
}

// TestReconciliationScheduleIsolationHTTP 验证损坏行不会阻塞健康来源，摘要审计幂等且存储失败不伪报成功。
// 真实 PG 最多一连接，CHECK 模拟审计失败并验证隔离标记回滚；harness 自动删除全部诊断和测试数据。
func TestReconciliationScheduleIsolationHTTP(t *testing.T) {
	h := newHarness(t)
	h.store.DB.SetMaxOpenConns(1)
	admin := h.adminSession()
	billing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/status" {
			writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
			return
		}
		_, _ = w.Write([]byte("{\"success\":true,\"data\":{\"count\":0}}\n"))
	}))
	defer billing.Close()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "isolation-fixture"})
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Isolation", "platform": "newapi", "base_url": billing.URL, "account_id": "7", "supplier_ids": []string{"isolation-fixture"}, "credential": "fixture-pat", "timezone": "UTC"}).json()
	id := source["id"].(string)
	path := "/reconciliation/sources/" + id
	plan := h.ok("PUT", path+"/schedule", admin, map[string]any{"enabled": true, "hour": 2, "lookback_days": 3}).json()
	now, _ := time.Parse(time.RFC3339Nano, plan["next_run"].(string))
	svc := &reconciliation.Service{Store: h.store, Key: h.gw.Cfg.GeneralSettings.MasterKey, ReadLocal: func(context.Context, reconciliation.Source, time.Time, time.Time) ([]reconciliation.LocalRecord, error) {
		return nil, nil
	}}
	collector := &reconciliation.Collector{Service: svc, Now: func() time.Time { return now }}
	if err := h.store.PutKV("reconciliation_schedule", "broken", `{"source_id":"broken","hour":{}}`); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.DB.Exec(`ALTER TABLE audit_logs ADD CONSTRAINT reject_corruption_audit CHECK (action <> 'reconciliation.storage.corrupt') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	if err := collector.Tick(t.Context()); err == nil {
		t.Fatal("坏行及审计失败必须可观察")
	}
	markers, _ := h.store.ListKV("reconciliation_corruption")
	if len(markers) != 0 {
		t.Fatal("审计失败未回滚诊断标记")
	}
	if _, err := h.store.DB.Exec(`ALTER TABLE audit_logs DROP CONSTRAINT reject_corruption_audit`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := collector.Tick(t.Context()); err == nil {
			t.Fatal("坏行必须继续报告")
		}
	}
	markers, _ = h.store.ListKV("reconciliation_corruption")
	if len(markers) != 1 {
		t.Fatal("重复扫描写了多份诊断", len(markers))
	}
	var audits int
	if err := h.store.DB.QueryRow(`SELECT count(*) FROM audit_logs WHERE action='reconciliation.storage.corrupt'`).Scan(&audits); err != nil || audits != 1 {
		t.Fatal("诊断审计没有恰好一次", audits, err)
	}
	jobs := h.ok("GET", "/reconciliation/jobs?source_id="+id, admin, nil).json()["data"].([]any)
	if len(jobs) != 1 || jobs[0].(map[string]any)["state"] != "succeeded" {
		t.Fatal("其他来源坏行阻塞了健康账单", jobs)
	}
	if err := h.store.PutKV("reconciliation_job", "broken-own", `{"id":"broken-own","source_id":"`+id+`","attempts":{}}`); err != nil {
		t.Fatal(err)
	}
	h.ok("PUT", path+"/schedule", admin, map[string]any{"enabled": false, "hour": 2, "lookback_days": 3})
	h.ok("DELETE", path, admin, nil)
	if _, err := h.store.GetKV("reconciliation_job", "broken-own"); err != nil {
		t.Fatal("删除来源丢弃损坏证据", err)
	}
}

// TestReconciliationScheduleBackoffHTTP 验证正在等待的手动任务令计划持久退避，重启不重复审计，恢复保留原窗口。
// 实际 HTTP 配置及 PostgreSQL 存储不 mock，受控时钟避免真实等待一分钟；harness 清理 schema。
func TestReconciliationScheduleBackoffHTTP(t *testing.T) {
	h := newHarness(t)
	h.store.DB.SetMaxOpenConns(1)
	admin := h.adminSession()
	billing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/status" {
			writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
			return
		}
		_, _ = w.Write([]byte("{\"success\":true,\"data\":{\"count\":0}}\n"))
	}))
	defer billing.Close()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "backoff-fixture"})
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Backoff", "platform": "newapi", "base_url": billing.URL, "account_id": "7", "supplier_ids": []string{"backoff-fixture"}, "credential": "fixture-pat", "timezone": "UTC"}).json()
	id := source["id"].(string)
	path := "/reconciliation/sources/" + id
	plan := h.ok("PUT", path+"/schedule", admin, map[string]any{"enabled": true, "hour": 2, "lookback_days": 3}).json()
	now, _ := time.Parse(time.RFC3339Nano, plan["next_run"].(string))
	queued := h.do("POST", path+"/jobs", admin, map[string]any{"from": "2026-11-30", "to": "2026-11-30"})
	if queued.status != 202 {
		t.Fatal(queued.describe())
	}
	jobID := queued.json()["id"].(string)
	// fixture 冻结该已登记手动任务的下次执行时刻；不改采集服务或来源鉴权。
	if _, err := h.store.DB.Exec(`UPDATE kv SET body=(body::jsonb || jsonb_build_object('not_before',$1::text))::text WHERE kind='reconciliation_job' AND id=$2`, now.Add(time.Hour).Format(time.RFC3339Nano), jobID); err != nil {
		t.Fatal(err)
	}
	svc := &reconciliation.Service{Store: h.store, Key: h.gw.Cfg.GeneralSettings.MasterKey, ReadLocal: func(context.Context, reconciliation.Source, time.Time, time.Time) ([]reconciliation.LocalRecord, error) {
		return nil, nil
	}}
	collector := &reconciliation.Collector{Service: svc, Now: func() time.Time { return now }}
	if err := collector.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	delayed := h.ok("GET", path+"/schedule", admin, nil).json()
	if delayed["not_before"] == nil || delayed["next_run"] != plan["next_run"] || delayed["last_error"] != "reconciliation_collection_busy" {
		t.Fatal("忙碌未保留窗口并退避", delayed)
	}
	var countBefore, countAfter int
	if err := h.store.DB.QueryRow(`SELECT count(*) FROM audit_logs WHERE action='reconciliation.schedule.update' AND object_id=$1`, id).Scan(&countBefore); err != nil {
		t.Fatal(err)
	}
	restarted := &reconciliation.Collector{Service: svc, Now: collector.Now}
	if err := restarted.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := h.store.DB.QueryRow(`SELECT count(*) FROM audit_logs WHERE action='reconciliation.schedule.update' AND object_id=$1`, id).Scan(&countAfter); err != nil || countAfter != countBefore {
		t.Fatal("重启扫描绕过退避并刷审计", countBefore, countAfter, err)
	}
	h.ok("POST", "/reconciliation/jobs/"+jobID+"/cancel", admin, nil)
	now, _ = time.Parse(time.RFC3339Nano, delayed["not_before"].(string))
	if err := restarted.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	advanced := h.ok("GET", path+"/schedule", admin, nil).json()
	if advanced["next_run"] == plan["next_run"] || advanced["not_before"] != nil || advanced["last_error"] != nil {
		t.Fatal("退避结束未推进并恢复健康", advanced)
	}
	jobs := h.ok("GET", "/reconciliation/jobs?source_id="+id, admin, nil).json()["data"].([]any)
	found := false
	for _, item := range jobs {
		job := item.(map[string]any)
		if job["trigger"] == "schedule" {
			found = true
			if job["state"] != "succeeded" {
				t.Fatal("恢复后定时任务未发布", job)
			}
		}
	}
	if !found {
		t.Fatal("没有恢复定时窗口")
	}
}

// TestReconciliationScheduleExternalWindowHTTP 验证扫描旧计划后外部推进窗口，仍能按当前来源范围暂停。
// 真实HTTP保存来源和计划，SQL模拟另一实例推进到期时间，单次Tick即观察更新；隔离schema自动清理。
func TestReconciliationScheduleExternalWindowHTTP(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "external-window"})
	body := map[string]any{"name": "External window", "platform": "newapi", "base_url": "http://127.0.0.1:1", "account_id": "7", "supplier_ids": []string{"external-window"}, "credential": "fixture-pat", "timezone": "UTC"}
	source := h.ok("POST", "/reconciliation/sources", admin, body).json()
	id := source["id"].(string)
	path := "/reconciliation/sources/" + id
	h.ok("PUT", path+"/schedule", admin, map[string]any{"enabled": true, "hour": 2, "lookback_days": 3})
	body["upstream_key_ids"] = []string{"changed"}
	h.ok("PUT", path, admin, body)
	now := time.Now().UTC()
	c := &reconciliation.Collector{Service: &reconciliation.Service{Store: h.store, Key: h.gw.Cfg.GeneralSettings.MasterKey}, Now: func() time.Time { return now }}
	if err := c.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.DB.Exec(`UPDATE kv SET body=(body::jsonb || jsonb_build_object('next_run',$1::text))::text WHERE kind='reconciliation_schedule' AND id=$2`, now.Format(time.RFC3339Nano), id); err != nil {
		t.Fatal(err)
	}
	if err := c.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	plan := h.ok("GET", path+"/schedule", admin, nil).json()
	if plan["enabled"] != false || plan["last_error"] != "reconciliation_source_changed" {
		t.Fatal("外部窗口更新被旧扫描缓存遮住", plan)
	}
}
