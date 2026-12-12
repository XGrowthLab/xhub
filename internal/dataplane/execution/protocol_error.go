package execution

import (
	"errors"
	"fmt"
	"net/http"
	"strings"

	dpdiagnostics "github.com/sunqirui1987/xhub/internal/dataplane/diagnostics"
	llmdialogue "github.com/sunqirui1987/xhub/internal/llm/dialogue"
	"github.com/sunqirui1987/xhub/internal/util"
)

// writeProtocolValidation 返回入站协议校验错误；source 为登记的入口协议，err 为解析或历史恢复错误。
// 仅在外发前调用。字段未知时保留已有校验说明和阶段，仍记录到调用日志。
func writeProtocolValidation(w http.ResponseWriter, path, source string, err error) {
	field, detail := "", err.Error()
	var fieldError *llmdialogue.RequestFieldError
	if errors.As(err, &fieldError) {
		field, detail = fieldError.Field, fieldError.Message
	}
	problems := []dpdiagnostics.ProtocolProblem{dpdiagnostics.NewProtocolProblem(field, "", detail)}
	writeProtocolRejection(w, path, http.StatusBadRequest, "unsupported_capability", "request_validation", source, "", problems, nil)
}

// writeProtocolRejection 为普通入口记录并写回外发前的兼容拒绝；path、status、kind 选择错误包络。
// stage、source、reason、problems、routing 为公开诊断和仅供日志的快照，约束见 recordProtocolRejection。
// 无返回值，直接写入响应；透传还需原有稳定原因码，因此只复用下方的记录和格式化步骤。
func writeProtocolRejection(w http.ResponseWriter, path string, status int, kind, stage, source, reason string, problems []dpdiagnostics.ProtocolProblem, routing map[string]any) {
	message, field := recordProtocolRejection(w, stage, source, reason, problems, routing)
	util.WriteTypedFieldError(w, path, status, kind, message, field)
}

// recordProtocolRejection 为普通和透传入口登记失败阶段 stage、入口协议 source 与已确认的问题 problems。
// w 接收阶段响应头和失败日志，routing 是只供日志的路由快照。reason 可提供受控的总体说明；
// problems 至少含一条可公开的诊断。返回公开错误消息和唯一可定位字段（否则为空），不写状态或正文。
func recordProtocolRejection(w http.ResponseWriter, stage, source, reason string, problems []dpdiagnostics.ProtocolProblem, routing map[string]any) (string, string) {
	diagnostic := &dpdiagnostics.ProtocolRejection{Stage: stage, Source: source, Problems: problems}
	dpdiagnostics.RecordEarlyFailure(w, &dpdiagnostics.UpstreamDiagnostics{Protocol: diagnostic, Routing: routing})
	var message strings.Builder
	fmt.Fprintf(&message, "XHub blocked the %s request before sending it upstream", source)
	if reason != "" {
		message.WriteString(". " + reason)
	}
	field := problems[0].Field
	for _, problem := range problems {
		message.WriteString(". ")
		if problem.Target != "" {
			message.WriteString("Target protocol " + problem.Target + ". ")
		}
		if problem.Field != "" {
			message.WriteString(problem.Field + ": ")
		}
		message.WriteString(problem.Details)
		if field != problem.Field {
			// 多个字段均写入 message；只有唯一字段时才设置 OpenAI 的单字段 param。
			field = ""
		}
	}
	w.Header().Set("X-XHub-Error-Stage", stage)
	return message.String(), field
}
