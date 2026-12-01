package gateway

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation"
	"github.com/sunqirui1987/xhub/internal/util"
)

// reconciliationJobsModule 挂载异步采集及明确启停的计划，不注册推理接口。
func reconciliationJobsModule(s *Server) util.Module {
	return util.Bind("reconciliation-jobs", func(reg util.Registrar) {
		for _, path := range []string{"POST /reconciliation/sources/{id}/jobs", "GET /reconciliation/jobs", "GET /reconciliation/jobs/{id}", "POST /reconciliation/jobs/{id}/cancel", "GET /reconciliation/sources/{id}/schedule", "PUT /reconciliation/sources/{id}/schedule"} {
			reg.Handle(path, s.reconciliationJobsHTTP)
		}
	})
}

// reconciliationCollector 复用加密来源和精确对账引擎；每个请求无后台 goroutine，任务由监听生命周期推进。
func (s *Server) reconciliationCollector() *reconciliation.Collector {
	return &reconciliation.Collector{Service: s.reconciliationService()}
}

// reconciliationJobsHTTP 仅允许平台管理员创建/取消任务和改变计划；错误只返回稳定翻译码。
func (s *Server) reconciliationJobsHTTP(w http.ResponseWriter, r *http.Request) {
	principal := s.requireManage(w, r)
	if principal == nil {
		return
	}
	c := s.reconciliationCollector()
	c.Service.Actor = reconciliation.ResolutionActor{ID: principal.UserID, Kind: "session"}
	key := r.PathValue("id")
	status := http.StatusOK
	var result any
	var err error
	read := func(out any) bool {
		r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		d := json.NewDecoder(r.Body)
		d.DisallowUnknownFields()
		var extra any
		if d.Decode(out) != nil || d.Decode(&extra) != io.EOF {
			util.WriteError(w, 400, "reconciliation_invalid", "reconciliation_invalid")
			return false
		}
		return true
	}
	switch {
	case strings.HasSuffix(r.URL.Path, "/schedule"):
		if r.Method == http.MethodPut {
			var input reconciliation.CollectionSchedule
			if !read(&input) {
				return
			}
			result, err = c.SaveSchedule(r.Context(), key, input)
		} else {
			if _, _, err = c.Service.Source(key); err == nil {
				result, err = c.Schedule(key)
			}
		}
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/cancel"):
		var job reconciliation.CollectionJob
		job, err = c.Cancel(r.Context(), key)
		result = reconciliation.PublicJob(job)
	case r.Method == http.MethodPost:
		var input reconciliation.RunInput
		if !read(&input) {
			return
		}
		var job reconciliation.CollectionJob
		job, err = c.Enqueue(r.Context(), key, input)
		result = reconciliation.PublicJob(job)
		status = http.StatusAccepted
	case key != "":
		var job reconciliation.CollectionJob
		job, err = c.Job(key)
		result = reconciliation.PublicJob(job)
	default:
		var jobs []reconciliation.CollectionJob
		jobs, err = c.Jobs(r.URL.Query().Get("source_id"))
		for i := range jobs {
			jobs[i] = reconciliation.PublicJob(jobs[i])
		}
		result = map[string]any{"data": jobs}
	}
	if err != nil {
		code, message := reconciliation.StringError(err)
		util.WriteError(w, code, message, message)
		return
	}
	util.WriteJSON(w, status, result)
}
