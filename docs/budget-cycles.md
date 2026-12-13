# Organization allowance cycles

Under **Monthly forms → Budget cycles**, organization administrators can enable monthly personal allowances for explicitly selected members. Forms are optional. Submitting a form does not allocate money. All amounts are USD.

## Configure and preview

Choose a monthly day (1–31 or month end), local time and IANA time zone; set a default allowance and optional member overrides. Preview the exact first period, existing budgets and allocation conflicts before saving. An existing individual reset schedule must be explicitly disabled first; that does not erase spending.

First activation starts at the next complete boundary. For example, configuring the 5th at midnight in `Asia/Shanghai` on December 8 starts January 5, not immediately. Days missing in a short month clamp to month end and return to the selected day next month. DST gaps advance to the first valid minute; repeated wall times use their first occurrence.

## Current adjustments and future rules

Authorized budget administrators set a member’s target total allowance and record a reason. The base allowance stays separate from this period’s adjustments. An increase from 1,000 to 1,500 expires at the next period, which restores 1,000. Retries do not apply an adjustment twice.

Changing the schedule preserves the current end. Moving a reset from the 5th to the 10th can create a February 5–10 transition period. It receives the configured allowance without implicit daily proration. Changing the base does not rewrite a current period.

## Parent limits and failures

Organization, team, project and key budget modes remain unchanged. Resetting a personal allowance neither increases parent limits nor resets key spending. If parent allocation is insufficient, the batch is blocked atomically and shows its reason. The background scanner or next request retries after correction. A persistent five-second retry backoff prevents repeated failed batches from monopolizing billing locks across instances. Expired temporary allowances cannot continue to be used; admitted requests can still settle, and other organizations proceed independently.

If the entire current batch has never activated, an administrator may remove an inactive or transferred member from the policy to cancel that member’s pending allocation and retry the remaining frozen allowances. For an already active batch, membership changes still take effect next period.

## Stop and return to cumulative budgets

Disabling the policy stops renewal at the current end. It does not leave temporary increases spendable indefinitely. Once the period has ended and renewal is stopped, an organization/platform administrator can explicitly release a member by specifying a new cumulative total and reason. Spending and period history remain; the previous individual schedule is not restored.

If spending is 40 and the new cumulative total is 100, the remaining balance is 60, not a fresh 100. Legacy individual, bulk and team budget writers reject overwriting managed allowances and explain where to adjust them.

## Reporting and permissions

Employees read their own periods. Team budget administrators retain their existing scope; policy management and release require organization/platform administration. A scoped `usage.export` role can export financial data without acquiring budget, model or key permissions.

Exports accept explicit absolute start/end timestamps (inclusive/exclusive), up to 366 days, and include metadata plus separate allowance, actual-usage and adjustment sheets. A calendar month spanning two allowance periods lists their limits separately, never as a summed monthly cap. Usage covers the intersection with the report range and keeps the department at request start. Zero-usage periods remain visible. Monthly form usage exports attach the same information only for that form’s participants.

Each export is an immutable version. Delayed charges appear in newly generated versions; old downloads do not change and always recheck current export permissions.

## Runtime and scope

Background scanning and request admission both catch up due periods. Multiple instances, restarts and retries do not grant twice. Downtime spanning months grants only the current window. Billing retains request-start time and original organization/team, including in-flight settlement and durable spool replay.

Existing soft budgets remain: positive balance admits a request, and actual in-flight charges may overshoot. This feature adds no estimated-cost hard reservation or model/key privileges. Migration creates tables only; no company is automatically enrolled.

Approval workflows, delegates and inbox notifications are configured separately in [Quota approvals](quota-approvals.md). Form-driven allocation, HR synchronization and parent budget resets remain out of scope. JSON export snapshots currently have no automatic retention policy.

See the [handler index](development/en/handler-index.md) and [issue #312](https://github.com/XGrowthLab/xhub/issues/312).

If usage belongs to a department after a transfer but the original allowance period belongs to an unauthorized department, this complete report explicitly refuses to omit those charges. Ask an administrator authorized for both departments to export it. Each report is limited to 10,000 periods, usage groups or adjustments; use a shorter range if exceeded. History lists explicitly reject more than 10,000 periods; the current overview is independent of history size.

## Early access and team limits

After saving, select newly enrolled members with no spend or holds and preview their transition period. Confirm its dates and full base allowances with a reason. No proration applies. The original renewal date and other members are unchanged.

Team administrators can request an increase to a fixed team cap. A different organization or platform administrator must review it. Membership, the current cap and parent capacity are checked again. Recheck the original allocation after approval. A personal request never raises the parent budget.
