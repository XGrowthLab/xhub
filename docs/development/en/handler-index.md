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
