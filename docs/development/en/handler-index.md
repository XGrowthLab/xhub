# HTTP handler source index

Use the method/path tables in the [source index](../zh-CN/handler-index.md) to find registration files and handlers. These identifiers are shared between languages. They are not request/response schemas or a generated OpenAPI contract.

~~~bash
rg 'GET|POST|DELETE|PATCH' internal/gateway/*/mount.go
~~~

| Area | Source |
| --- | --- |
| Models / prices | [models/mount.go](../../../internal/gateway/models/mount.go) |
| Identity | [identity/mount.go](../../../internal/gateway/identity/mount.go) |
| Keys | [keys/mount.go](../../../internal/gateway/keys/mount.go) |
| Preferences | [prefs/mount.go](../../../internal/gateway/prefs/mount.go) |
| Usage | [usage/mount.go](../../../internal/gateway/usage/mount.go) |

| Method and path | Handler | Registration source |
| --- | --- | --- |
| `GET /admin/runtime-settings` | `runtimeSettingsHTTP` | [runtime_settings.go](../../../internal/gateway/runtime_settings.go) |
| `PUT /admin/runtime-settings` | `runtimeSettingsHTTP` | [runtime_settings.go](../../../internal/gateway/runtime_settings.go) |
| `GET /account/log-capture` | `LogCaptureSettings` | [mount.go](../../../internal/gateway/identity/mount.go) |
| `PUT /account/log-capture` | `LogCaptureSettings` | [mount.go](../../../internal/gateway/identity/mount.go) |
| `GET /notifications` | `NotificationsList` | [mount.go](../../../internal/gateway/identity/mount.go) |
| `GET /notifications/market-detail` | `NotificationMarketDetail` | [mount.go](../../../internal/gateway/identity/mount.go) |
| `GET /notifications/unread` | `NotificationsUnread` | [mount.go](../../../internal/gateway/identity/mount.go) |
| `POST /notifications/read` | `NotificationsRead` | [mount.go](../../../internal/gateway/identity/mount.go) |
| `GET /spend/logs/ui/filter-options` | `LogFilterOptions` | [mount.go](../../../internal/gateway/usage/mount.go) |
| `GET /reconciliation/sources/{id}/period` | `reconciliationHTTP` | [reconciliation.go](../../../internal/gateway/reconciliation.go) |

The reconciliation period endpoint reads one daily, weekly, or monthly collection snapshot in the source timezone. An uncollected period is not a zero bill; overlapping historical windows are never combined.

[Consumer API guide](api-reference.md)

[SAML configuration and metadata registration](saml-login.md)

[Manual reconciliation of uncertain charges](budget-reconciliation.md)

## Upstream protocol detection

[Configuration and validation boundaries](upstream-protocol-detection.md). Requires a platform administrator and an existing saved deployment.

| Method and path | Handler | Registration |
| --- | --- | --- |
| `POST /model/protocol_probe` | `ProbeProtocol` | [mount.go](../../../internal/gateway/models/mount.go) |

| `POST /price/deployments/policy` | `SetDeploymentPricePolicy` | [mount.go](../../../internal/gateway/models/mount.go) |
| `GET /price/deployments/history` | `DeploymentPriceHistory` | [mount.go](../../../internal/gateway/models/mount.go) |
| `POST /price/deployments/reference` | `SetDeploymentPriceReference` | [mount.go](../../../internal/gateway/models/mount.go) |
| `POST /price/deployments/reference/check` | `CheckDeploymentOfficialReference` | [mount.go](../../../internal/gateway/models/mount.go) |

## Monthly forms and organization business roles

[Monthly forms guide](../../monthly-forms.md). These endpoints require a login session and recheck each action within its organization/team scope. Recording a choice does not change a gateway budget.

| Method and path | Handler | Registration source |
| --- | --- | --- |
| `GET /cycle-studio` | `CycleStudio` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /cycle-studio` | `CycleStudio` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /monthly-forms/context` | `MonthlyContext` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /monthly-forms` | `MonthlyForms` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /monthly-forms` | `MonthlyForms` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /monthly-forms/{form_id}` | `MonthlyFormDetail` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `PUT /monthly-forms/{form_id}` | `MonthlyFormDetail` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /monthly-forms/{form_id}/benefits` | `MonthlyBenefits` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /monthly-forms/{form_id}/benefits` | `MonthlyBenefits` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /monthly-forms/{form_id}/lifecycle` | `MonthlyLifecycle` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /monthly-forms/{form_id}/publish` | `MonthlyPublish` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /monthly-forms/{form_id}/entries` | `MonthlyEntries` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `PUT /monthly-forms/{form_id}/response` | `MonthlyResponse` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `PUT /monthly-forms/{form_id}/entries/{user_id}` | `MonthlySupplement` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /monthly-forms/{form_id}/export` | `MonthlyExport` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /monthly-forms/{form_id}/export` | `MonthlyExport` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /monthly-exports/{export_id}` | `MonthlyExportDownload` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /monthly-roles` | `MonthlyRoles` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /monthly-roles` | `MonthlyRoles` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `PUT /monthly-roles/{role_id}` | `MonthlyRoleDetail` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `DELETE /monthly-roles/{role_id}` | `MonthlyRoleDetail` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `PUT /monthly-roles/{role_id}/members` | `MonthlyRoleMembers` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |


## Organization allowance cycles

[Cycle guide](../../budget-cycles.md). Session-only endpoints; configuration and adjustments retain existing budget permissions. Export uses scoped `usage.export`.

| Route | Handler | Source |
| --- | --- | --- |
| `GET /budget-cycles` | `BudgetCycles` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `PUT /budget-cycles` | `BudgetCycles` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /budget-cycles/bridge` | `BridgeBudgetCycle` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /budget-cycles/team-limits` | `TeamLimitRequest` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /budget-cycles/preview` | `BudgetCyclePreview` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /budget-cycles/periods` | `BudgetCyclePeriods` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /budget-cycles/periods/{period_id}/adjustments` | `BudgetCycleAdjust` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `POST /budget-cycles/members/{user_id}/release` | `BudgetCycleRelease` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /budget-cycles/export` | `BudgetCycleExport` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |
| `GET /budget-cycle-exports/{export_id}` | `BudgetCycleExportDownload` | [monthly_mount.go](../../../internal/gateway/identity/monthly_mount.go) |

## Quota approval workflows

[Approval guide](../../quota-approvals.md). Session-only endpoints; each action and team scope is checked independently. Approving a request does not grant direct budget management permissions.

| Route | Handler | Source |
| --- | --- | --- |
| `GET /quota-approvals/context` | `QuotaApprovalContext` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `PUT /quota-approvals/policy` | `QuotaApprovalPolicy` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `GET /quota-approvals/delegations` | `QuotaApprovalDelegations` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `POST /quota-approvals/delegations` | `QuotaApprovalDelegations` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `PUT /quota-approvals/delegations/{delegation_id}` | `QuotaApprovalDelegations` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `GET /quota-approvals/requests` | `QuotaApprovalRequests` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `POST /quota-approvals/requests` | `QuotaApprovalRequests` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `GET /quota-approvals/requests/{request_id}` | `QuotaApprovalDetail` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `POST /quota-approvals/requests/{request_id}/decision` | `QuotaApprovalDecision` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `POST /quota-approvals/requests/{request_id}/withdraw` | `QuotaApprovalWithdraw` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `POST /quota-approvals/requests/{request_id}/retry` | `QuotaApprovalRetry` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
| `POST /quota-approvals/requests/{request_id}/reassign` | `QuotaApprovalReassign` | [quota_approval_mount.go](../../../internal/gateway/identity/quota_approval_mount.go) |
