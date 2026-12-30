# Monthly forms and reports

[简体中文](monthly-forms.zh-CN.md) · [Documentation](README.md)

Monthly forms collect a single choice from existing XHub employees for a specified period, such as a company gateway allowance or tool reimbursement. Each organization defines its own question, options, default, USD amounts, dates and teams. LDAP or an HR directory is not required.

Existing forms remain **collection only**. An organization administrator can link a new form to a cycle and confirm allocations after the deadline. See [Budget cycles](budget-cycles.md) for organization-wide allowances and [Quota approvals](quota-approvals.md) for current-period increases and delegates. Existing individual monthly refresh settings remain effective; see [individual monthly budgets](development/en/user-monthly-budget.md).

## Configure and publish

Open **Monthly forms → Organization collection**, select an organization and create a draft. Set its month, question, opening and closing times, effective period, timezone, options and default. Linked forms require a gateway amount for each choice. Reimbursement caps are optional. Zero is explicit. Select all teams or specific teams, save and publish after review.

Enter local times in the selected IANA timezone. For Shanghai midnight, enter 00:00 on the Shanghai date. Choose a unique time outside daylight saving gaps and folds. Opening must precede closing, closing cannot follow period start, and the period end is exclusive. The API also accepts `user_ids` to restrict participation to named existing members within `team_ids`.

Each period is published manually. Publication freezes its configuration and participant list. New employees do not silently enter already published forms. Overlapping published periods for the same member in an organization are rejected.

## Fill in and correct

Employees use **My submissions** to make or change a choice before the deadline. The latest successful save wins. The server locks employee writes at the exact closing time without depending on a scheduler.

Unfilled entries remain visible and use the configured default without pretending the employee submitted it. After closing, an authorized operator can supplement an entry with a required reason. Audits retain the actor and before/after choices. Stale revisions are rejected to avoid overwriting a newer change.

## Delegate the work

Organization and platform administrators create named roles, choose permissions and assign existing members in **Role access**. Each action has its own organization or team scope: read forms, edit drafts, publish, read other submissions, supplement, export choices and export usage.

For example, a finance role may read, supplement and export the Product team's entries. Reading and supplementing are separate grants. Grants from different roles never combine one role's action with another's scope. These roles confer no model, key, conversation-content or existing budget-management permission. Only organization and platform administrators manage these roles in this phase.

## Export Excel

| Report | Data |
| --- | --- |
| Choices | Member ID, name, email, team at publication, effective choice, option amount, submission status, update time and correction reason |
| Usage | The same columns plus team at consumption, total requests, input/output tokens and actual USD cost |

Both reports include a metadata sheet with the form, month, timezone, deadline, exact reporting period, export ID, version and generation time. Unfilled and zero-usage members remain present. The stable XHub member ID is the join key; the system does not assume an email prefix is an LDAP or employee ID.

Usage comes from `usage_events`, with inclusive start and exclusive end. It does not depend on retained request bodies or error logs. Request totals count the events in that billing source, not every rejected gateway access. Historical spending stays with the team recorded when it occurred, so a transferred member can have multiple rows. Option amounts and actual spending are separate; usage exports attach period base allowances and adjustments when organization cycles are enabled.

Every new export saves an immutable data snapshot with a new version. Corrections or late billing can be reflected by generating another version. Historical downloads recheck current permissions; revoked or narrowed access blocks a report outside the new scope. Original names, choices and reasons are preserved while headings and system statuses follow the selected language. Text cells cannot execute as Excel formulas.

## Current limits

- Existing accounts only; no provisioning, HR synchronization or SSO changes.
- At most 10,000 participants per publication and 10,000 usage rows per export. Over-limit operations fail explicitly rather than truncating.
- At most 1,000 forms per organization list. History is not deleted automatically.
- JSON export snapshots remain in the database; XLSX files are generated in memory. Each new version adds storage. Automatic retention and cleanup are not implemented yet.
- Publication and export validate Excel text limits and finite amounts, returning a field-specific error without saving a failed report. Current profile data can be corrected before publication. Invalid historical identity or billing fields require an administrator's controlled repair; editing a current name does not rewrite a published snapshot.
- Automatic recurring publication, department trees, built-in role templates and separate form feature switches remain deferred. Budget cycles and quota approvals are configured independently and are not automatically enabled for an organization.
- Existing budgets, model/Key permissions and coverage thresholds remain unchanged.

See the [developer notes](development/monthly-forms.md) for the HTTP contract and persistence boundaries.

## Monthly allowances

Organization allowance cycles can be configured independently from forms. See [Budget cycles](budget-cycles.md) for preview, monthly renewal, temporary adjustments and financial exports. To allocate by choice, save a policy first and reuse the next period in the form. Allow time for review between the deadline and activation.

1. Check the question and roster before publishing. All selected members need enrollment. Withdraw an unopened, unanswered form, close an open form early or void a linked form before the period starts. Voiding never reverses existing charges.
2. After collection closes, review defaults, overrides, reimbursement caps and parent capacity. Confirm one or more rows with a reason. Scheduled rows are checked again when due. Resolve parent limits before retrying a blocked period.
3. A confirmation applies to one period. The cycle policy applies if a row is unconfirmed, corrected after confirmation or linked to a superseded policy. Review affected rows again. After expiry only the response can be corrected. Re-export to check effective choices and times. Previous downloads remain unchanged.
4. Employees can request a different plan after closing. HR corrections change the response only. An administrator must review changes and cannot approve their own request. A new base of 500 with a temporary increase of 100 leaves 300 after 300 in charges. The target must cover charges and holds. Reimbursements are separate and never trigger a payment. Refer settled claims to finance.
5. Organization details and monthly forms share the same role bindings. Scope HR to response visibility and grant corrections separately. Finance can export without online row access or approval powers.

## Team reviews with monthly credits

After enabling monthly credits, assign team admins in Teams. Link personal increases and plan changes to their workflows in Permissions and approvals. Choose the applicant’s team lead at the relevant step. You do not need a separate role per team. A single-reviewer step must resolve to one eligible reviewer.

This access covers only requests assigned to the admin in their own team. It ends when the admin steps down. Check any separate grants and reassign pending requests when handing over. Reviewing team increases and issuing credits directly require separate permissions.
