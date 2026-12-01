package execution

import (
	"net/http"

	"github.com/sunqirui1987/xhub/internal/config"
	dpcontract "github.com/sunqirui1987/xhub/internal/dataplane/contract"
	"github.com/sunqirui1987/xhub/internal/util"
)

// attemptSubmission 返回真实发送边界回调；没有持久化能力的单元宿主保持原行为。
// 参数是可信宿主、调用身份和已解析部署，回调在请求构造后运行；错误表示不能发送，无凭据进入日志。
func attemptSubmission(h any, callID string, dep config.ModelEntry, protocol string) func(*http.Request) error {
	return func(req *http.Request) error {
		host, ok := h.(dpcontract.AttemptHost)
		if !ok {
			return nil
		}
		id, err := host.BeginUpstreamAttempt(req.Context(), callID, dep, protocol, req.URL.EscapedPath())
		if err != nil {
			return err
		}
		// 独立尝试头由网关覆盖，不能信任调用方伪造；供应商自己的响应 ID 仍是账单关联依据。
		req.Header.Set("X-XHub-Attempt-Id", id)
		return nil
	}
}

// writeAttemptFailure 将发送前的存储故障映射为明确 503，已取消请求为 499；不公开内部数据库错误。
// 两类执行器调用，返回状态便于写最终零费用日志，不修改已经存在的供应商响应事实。
func writeAttemptFailure(w http.ResponseWriter, r *http.Request) int {
	status := 503
	code, message := "billing_storage_unavailable", "upstream attempt tracking is unavailable"
	if r.Context().Err() != nil {
		status, code, message = 499, "request_cancelled", "request cancelled before upstream submission"
	}
	util.WriteTypedError(w, r.URL.Path, status, code, message)
	return status
}
