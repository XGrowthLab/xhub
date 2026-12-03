package reconciliation

import (
	"strings"
	"time"
)

// ResolutionActor 是人工处理时冻结的操作者身份，来自已鉴权管理员，不能由客户端填写。
// 展示快照独立于后续用户改名；原始密码、会话令牌及供应商凭据永远不参与此结构。
type ResolutionActor struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
	Name string `json:"name"`
}

// ResolutionInput 表示对单个不可变 finding 的追加处理，不修改原始差异或费用。
// ExpectedRevision 必须与最新版本相同，避免两位管理员同时操作覆盖对方的处理意见。
type ResolutionInput struct {
	FindingID        string `json:"finding_id"`
	Action           string `json:"action"`
	Reason           string `json:"reason"`
	Category         string `json:"category,omitempty"`
	Cause            string `json:"cause,omitempty"`
	ExpectedRevision int    `json:"expected_revision"`
}

// ResolutionEvent 保存一条不可覆盖的人工判断；状态只表示处理流程，不证明双方费用已相等。
// 从 open 可确认合理差异或等待供应商；重开适用于已有处理或证据完整的自动失败分类，时间与身份由服务器生成。
type ResolutionEvent struct {
	ID            string          `json:"id"`
	RunID         string          `json:"run_id"`
	FindingID     string          `json:"finding_id"`
	Revision      int             `json:"revision"`
	Action        string          `json:"action"`
	PreviousState string          `json:"previous_state"`
	State         string          `json:"state"`
	Reason        string          `json:"reason"`
	Category      string          `json:"category,omitempty"`
	Cause         string          `json:"cause,omitempty"`
	Actor         ResolutionActor `json:"actor"`
	CreatedAt     string          `json:"created_at"`
}

// prepareResolution 验证目标、理由和乐观版本，并生成仅追加的人工处理事件；不访问数据库或网络。
// run 为既有批次，previous 为锁内读取的最新事件，actor/now 为可信身份和时刻；错误不能产生半条记录。
func prepareResolution(run Run, previous *ResolutionEvent, input ResolutionInput, actor ResolutionActor, now time.Time) (ResolutionEvent, error) {
	if run.ID == "" {
		return ResolutionEvent{}, failure("storage", 500)
	}
	if actor.ID == "" || actor.Kind != "session" || now.IsZero() || input.ExpectedRevision < 0 || input.FindingID == "" {
		return ResolutionEvent{}, failure("invalid", 400)
	}
	var finding *Finding
	for i := range run.Findings {
		if run.Findings[i].ID == input.FindingID {
			finding = &run.Findings[i]
			break
		}
	}
	if finding == nil {
		return ResolutionEvent{}, failure("not_found", 404)
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" || len(reason) > 4000 {
		return ResolutionEvent{}, failure("invalid", 400)
	}
	revision, state := 0, "open"
	if previous != nil {
		if previous.ID == "" || previous.RunID != run.ID || previous.FindingID != input.FindingID || previous.Revision <= 0 || previous.Revision >= 1_000_000 || (previous.State != "open" && previous.State != "accepted" && previous.State != "waiting_supplier") {
			return ResolutionEvent{}, failure("storage", 500)
		}
		revision, state = previous.Revision, previous.State
	}
	if revision != input.ExpectedRevision {
		return ResolutionEvent{}, failure("resolution_conflict", 409)
	}
	category, cause, err := resolutionClassification(*finding, input)
	if err != nil {
		return ResolutionEvent{}, err
	}
	next := ""
	switch input.Action {
	case "accept_difference", "confirm_failure", "confirm_direct_call":
		next = "accepted"
	case "waiting_supplier":
		next = "waiting_supplier"
	case "reopen":
		// 自动归类的失败尚无人工历史，仍允许管理员直接放回待核查；不足以自动归类的原始记录不适用。
		if previous == nil {
			if !confirmableFailure(*finding) || (!run.CollectionComplete && finding.SupplierAmount == "") {
				return ResolutionEvent{}, failure("invalid", 400)
			}
		} else if state == "open" {
			return ResolutionEvent{}, failure("invalid", 400)
		}
		next = "open"
	default:
		return ResolutionEvent{}, failure("invalid", 400)
	}
	eventID, err := id()
	if err != nil {
		return ResolutionEvent{}, err
	}
	return ResolutionEvent{ID: eventID, RunID: run.ID, FindingID: input.FindingID, Revision: revision + 1, Action: input.Action, PreviousState: state, State: next, Reason: reason, Category: category, Cause: cause, Actor: actor, CreatedAt: now.UTC().Format(time.RFC3339Nano)}, nil
}
