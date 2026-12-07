# Monthly forms implementation / 月度填报实现

Product guides / 使用说明：[中文](../monthly-forms.zh-CN.md) · [English](../monthly-forms.md)

## Boundaries / 边界

`internal/iam/monthly_*.go` owns real session authorization, action-specific team scopes, form/entry revisions and immutable exports. `internal/gateway/identity/monthly_*.go` provides strict JSON handlers, localized errors and XLSX responses. `internal/exportxlsx` encodes OOXML using standard-library ZIP; user text is always an inline string. Frontend code lives in `components/monthly_forms` and `lib/http/monthlyForms.ts`.

领域层负责实时会话授权、动作绑定的团队范围、乐观版本与不可变导出。HTTP 层严格拒绝未知字段和超过 256 KiB 的 JSON，错误返回 `{error:{type,code,param,message}}`。业务角色不映射为旧管理员、预算或模型权限；API Key 不能调用本模块。角色撤销后，旧导出地址也重新校验整个文件的范围。

New tables / 新表：`monthly_forms`, `monthly_entries`, `monthly_roles`, `monthly_role_assignments`, `monthly_exports`. Schema initialization is additive; no historical user budgets or usage events are migrated. Entries snapshot identity at publication. Exports retain JSON, not XLSX binaries, with no automatic deletion yet.

发布名单和答卷按组织隔离。时间使用绝对时刻；截止、周期结束都为不包含的边界。导出使用可重复读事务，只锁当前表单分配版本，不进入全局账务写锁，也不触发个人额度刷新。版本竞争有限重试，审计失败与数据写入一同回滚。导出聚合来自真实账单，并保留发生时的团队归属。

## HTTP contract / 接口约定

All routes require a real authenticated user session. Successful writes return HTTP 200. Forms, roles and entries use `revision`; immutable exports use `version`. Read headers prevent caching employee data. The same service checks authorization inside mutations; UI capability flags are presentation only.

| Method and path | Input / Result |
| --- | --- |
| `GET /monthly-forms/context` | Accessible organizations, permissions, grants, teams; role admins also get member candidates |
| `GET /monthly-forms` | `organization_id`, optional `mine=true`; returns `forms` |
| `POST /monthly-forms` | `organization_id` + `MonthlyFormInput`; returns `form` |
| `GET /monthly-forms/{id}` | `form`, `my_entry`, `permissions` |
| `PUT /monthly-forms/{id}` | `MonthlyFormInput` only; no `id`, organization or derived fields |
| `POST /monthly-forms/{id}/publish` | `{revision}` |
| `GET /monthly-forms/{id}/entries` | Authorized `entries` |
| `PUT /monthly-forms/{id}/response` | `{option_id,revision}`; current employee only |
| `PUT /monthly-forms/{id}/entries/{user}` | `{option_id,revision,reason}`; authorized supplement |
| `GET /monthly-forms/{id}/export` | `kind=choices\|usage`, optional `locale`; creates snapshot and returns XLSX |
| `GET /monthly-exports/{id}` | Original snapshot as XLSX after current permission check |
| `GET /monthly-roles` | `organization_id`; returns `roles` |
| `POST /monthly-roles` | `organization_id,name,grants,revision` |
| `PUT /monthly-roles/{id}` | Same allowlisted fields; no `id`, `user_ids` or timestamps |
| `DELETE /monthly-roles/{id}` | `organization_id`, `revision` query parameters |
| `PUT /monthly-roles/{id}/members` | `{organization_id,user_ids,revision}`; empty array revokes all |

Export headers / 导出响应头：`X-Export-ID`, `X-Export-Version`, `X-Export-Created-At`. Downloading a new snapshot has a persistence side effect; retries create another version. Reuse `/monthly-exports/{id}` to redownload the same version. No exported file grants permanent access.

`MonthlyFormInput` and `MonthlyRoleInput` in `internal/iam/monthly_types.go` are the field definitions. Dates must use RFC 3339 offsets. `team_ids=[]` means all teams for an action; a team-limited operator cannot use it to expand access. `user_ids` further narrows the audience. Unknown permissions are rejected rather than ignored.

## Verification / 验证

- Domain: real isolated PostgreSQL for scope isolation, revisions, publication, response deadlines, corrections, audit rollback, export consistency and concurrent versions.
- HTTP regression: `bash scripts/regression.sh '^TestMonthlyForms'`, including local fixture model calls and comparison of exported billed usage.
- Browser E2E: `monthly-forms-en.test.ts` and `monthly-forms-zh-CN.test.ts`, covering roles, publication, employee changes, authorized correction and real XLSX download.
- Unit/component: strict body decoding, localized errors, safe workbook encoding, frontend DTO allowlists, form validation, capabilities and failed requests.

单元、后台回归与浏览器测试使用本地隔离数据并清理。没有访问生产数据、北森或付费供应商。外部企业 SSO 沿用现有会话身份，本阶段未连接客户 IdP 做新一轮在线登录验收；组织统一周期与审批仍在后续阶段。
