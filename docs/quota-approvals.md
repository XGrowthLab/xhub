# Current-period quota requests and approvals

Organizations can enable their workflow under **Monthly forms → Quota requests**. All amounts are USD. A request changes an active personal allowance period only; the next period restores its base allowance without deleting historical spend. The feature is disabled by default and does not change existing roles or budgets.

## Setup

1. Configure managed members in Budget cycles and wait for their first full active period.
2. Assign explicit organization roles and team scopes.
3. Configure approval steps and enable requests. Inbox notifications have a separate toggle.

| Action | Permission |
| --- | --- |
| `quota.request` | Submit and withdraw your own requests |
| `quota.review` | Act on the assigned node, or as its effective delegate |
| `quota.configure` | Configure the whole organization's workflow |
| `quota.delegate` | Configure delegations within the granted team scope |
| `quota.reassign` | Reassign the current pending node with a reason |

Permissions and scopes are bound per action. Review permission does not grant direct budget editing. Team administrators still need review permission. Organization and platform administrators cannot act on unassigned nodes or approve their own requests.

## Conditions and routing

The first step always runs. Later steps can compare either the requested total allowance or the increase against a configurable threshold using `>` or `>=`. Up to eight ordered steps are supported. Each step selects a named user or the applicant team's administrator. The latter must resolve to exactly one active eligible administrator; missing or ambiguous ownership is an explicit configuration error.

For example, with a 1,000 base allowance and a final approval condition of **total > 2,000**, a target of 1,800 or 2,000 requires department approval, while 2,200 requires department and final approval. These are configuration examples, not company-specific rules.

Requests freeze the policy version, amounts and resolved approvers at submission. Policy edits affect new requests only. Disabling requests does not cancel existing ones. Authorized reassignment changes only the current undecided node and retains an audit trail.

## Request and decision flow

Employees enter the target total and a reason for their current period, then follow progress in My requests. Only one unresolved request is allowed per period and user. The target must exceed the current allowance. Before application, the employee may withdraw with a reason and submit again.

Approvers open their inbox, inspect the original and target amounts, expiry and history, then approve or reject with a reason. The final approval attempts to apply the allowance. **Approval and successful application are distinct outcomes.**

If parent allocation is insufficient, the request retains approved steps and shows execution failed. After an authorized administrator resolves the existing parent limits, the effective final approver may retry. Every retry rechecks the complete approval chain, current period, membership and original budget limits; it never applies an increase twice.

## Delegation and reassignment

Delegation specifies the principal, delegate, teams and validity dates, with an exclusive end and a maximum duration of 366 days. Both users must already hold review permission for that scope. Chained delegation and self-approval are not allowed.

Disabling a delegation, expiry or revocation immediately prevents further handling. History retains both the principal and actual actor. If an earlier delegate approval becomes invalid before final execution, application fails explicitly; the employee can withdraw and resubmit under current rules.

Reassignment requires its own permission and a reason. It replaces only the pending node, never completed decisions.

## Failure handling

| Condition | Result |
| --- | --- |
| Insufficient organization or team allocation | No increase; resolve the parent limit, then retry with authorization |
| Manual allowance change since submission | Do not overwrite it; withdraw and resubmit |
| Changed department, revoked permission or expired delegation | Reject stale authority and explain the reason |
| Period ended | Show expired; never move the increase into the next period |
| Duplicate click or uncertain network response | Idempotent command and a single allowance adjustment |
| Inbox delivery temporarily unavailable | Preserve the business result and retry delivery in the background every minute |
| Old notification opened after access is revoked | Recheck current permissions and deny the details |

Notifications store only the organization/request identifiers, event and status. They contain no names, amounts, reasons or arbitrary URLs. If you lose access to an organization or the organization is disabled, its reminders disappear from your inbox and unread count. You cannot mark them as read using an old ID. Restoring access within the retention period brings back the original messages and their read status. Viewing or acting on a request still requires current permissions. Check the request details for the latest status.

## Compatibility and scope

Execution reuses the cycle adjustment ledger and existing hierarchical allocation checks. It does not reset or raise organization, team or Key limits, expand model access or change soft-budget behavior. Existing authorized budget managers retain direct cycle adjustments with a reason; approval roles do not receive this permission.

Full team/organization limit approval workflows, department trees, HR automation, Beisen and automatic allowance changes based on form choices remain outside this phase. Requests and audit facts are retained. Inbox messages keep the existing 90-day cleanup policy. See [Budget cycles](budget-cycles.md) for period and financial exports.

Request lists load 100 entries per page. Historical growth does not disable the whole list. Pagination cursors also check organization and visibility.

Delegation configuration lists currently have an explicit 1,000-record limit. Exceeding it returns an error rather than silently omitting records. Delegation archival and pagination can be extended later; runtime authorization does not depend on this list.
