# Monthly forms and reports

[简体中文](monthly-forms.zh-CN.md) · [Documentation](README.md)

Monthly forms collect a single choice from existing XHub employees for a specified period, such as a company gateway allowance or tool reimbursement. Each organization defines its own question, options, default, USD amounts, dates and teams. LDAP or an HR directory is not required.

Monthly forms are the phase-one capability of [#312](https://github.com/XGrowthLab/xhub/issues/312). **Selecting an option does not change a gateway budget.** See [Budget cycles](budget-cycles.md) for organization-wide allowances and [Quota approvals](quota-approvals.md) for current-period increases and delegates. Existing individual monthly refresh settings remain effective; see [individual monthly budgets](development/en/user-monthly-budget.md).

## Configure and publish

Open **Monthly forms → Organization collection**, select an organization and create a draft. Set its month, question, opening and closing times, effective period, timezone, options and default. Option amounts are descriptive and may be blank. Select all teams or specific teams, save and publish after review.

The current date inputs explicitly use UTC; employee displays use the configured IANA timezone. For example, January 1 at 00:00 in Shanghai is December 31 at 16:00 UTC. Opening must precede closing, closing cannot follow period start, and the period end is exclusive. The API also accepts `user_ids` to restrict participation to named existing members within `team_ids`.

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

Organization allowance cycles can be configured independently from forms. See [Budget cycles](budget-cycles.md) for preview, monthly renewal, temporary adjustments and financial exports. A form choice does not automatically change an allowance.
