# Routing templates

Save a complete template, then bind it to a key, team or organization. Resolution selects the first whole template in key → team → organization → platform order; it does not merge fields.

## Example

~~~json
{
  "model_routes": [{
    "model": "chat-main", "strategy": "traffic-split",
    "allocations": [
      {"deployment_id": "deployment-a", "weight": 3},
      {"deployment_id": "deployment-b", "weight": 7}
    ]
  }],
  "retry_policy": {
    "max_attempts": 2, "timeout_seconds": 60,
    "failure_threshold": 3, "cooldown_seconds": 60
  },
  "routing_groups": [{
    "group_name": "chat-pool", "models": ["chat-main", "chat-fast"],
    "routing_strategy": "cost-based-routing"
  }],
  "fallbacks": [{"chat-pool": ["chat-backup"]}],
  "context_window_fallbacks": [{"chat-main": ["chat-long"]}],
  "content_policy_fallbacks": []
}
~~~

## Contract

| Field | Behavior |
| --- | --- |
| model_routes | Exact public model rules; strategy required |
| allocations omitted | Inherit model default weights |
| allocations: [] | All compatible deployments use weight 1 |
| explicit weight 0 | Exclude the deployment |
| max_attempts | Attempts per deployment, including the first |
| timeout_seconds | Timeout per attempt |
| failure_threshold: 0 | Disable passive cooldown |
| cooldown_seconds: 0 | Disable passive cooldown |

retry_policy is optional; omit it to inherit system runtime defaults. All four fields are required when overriding. Reject unknown fields, invalid references, duplicate models, negative/nonfinite weights and fallback cycles. Streaming output prevents switching providers. Ambiguous task creation must not be repeated.

## Check the current key route

In the route template library, open a template's actions menu, choose **Apply template**, select a key and expand **Check the current key route**. This shows the active binding. Use the editor's draft preview for pending changes.

1. Choose a public model or an active routing group and an endpoint. Chat, Messages and Responses offer streaming and function call samples. Responses also offers web search. The gateway parses samples locally without provider calls, charges or rate limit usage.
2. Review candidate deployments, exclusions, traffic shares and fallback order. Live requests also depend on the budget, rate limits and current health.
3. After a real request with the same key, paste the value of the `x-litellm-call-id` response header into **Compare with a real request** and select **View log**. The log page rechecks session permissions. Never paste an API key.

To call `POST /route_template/preview`, submit `key_id`, `model_name`, `endpoint_id` and an optional `request` using a user session. The caller must be able to read the key and select its route. The key must be active and allowed to use the model. Omit `body`, `template_id`, `organization_id` and `team_id` to avoid overriding the binding.

## Source and verification

[internal/router/settings.go](../../../internal/router/settings.go)

~~~bash
go test ./internal/router -count=1
~~~

[Test prerequisites](testing.md) · [Next: routing-groups](routing-groups.md)

## System runtime defaults and template exceptions

Platform administrators can use **Admin settings → Runtime settings** to save the default upstream timeout, attempts per deployment, failure threshold, cooldown and billing log capacity. Changes are stored in the shared configuration database and read for new requests. Already running attempts retain their execution policy. A missing or reset policy uses one attempt, a 600-second timeout, failure threshold 3 and disabled passive cooldown.

A selected template may omit `retry_policy` to inherit system defaults dynamically. In the editor, leave **Inherit system execution defaults** selected. For a special workload, clear it and supply all four policy fields. Explicit existing templates retain their settings. Key → team → organization template selection still chooses one whole template; it never mixes policy fields from different scopes. Preview uses the same system defaults as execution.

Billing log capacity is per instance, independent of template selection. Without a system override, the instance uses `XHUB_USAGE_SPOOL_MAX_BYTES` or the 4 GiB built-in default. With the default 16 MiB reservation, 4 GiB permits up to 256 concurrent reservations **with an empty queue**. Unsettled records and the entry limit reduce that number. This budget controls admission based on storage capacity. Throughput and memory use depend on workload and available resources. Increasing it does not allocate disk space. Reducing it limits new admission, lets existing reservations finish and never deletes billing records. The storage write allowance retains its high-water mark during the process lifetime to protect those records.

Persistence must already be enabled by deployment configuration. Directory, per-record reservation size and entry limit remain startup settings. Storage faults and exhausted capacity still reject unsafe admission. Saving runtime settings cannot extend client, reverse-proxy or supplier timeouts. Retries may increase cost. A database read failure is surfaced rather than silently resetting a saved policy.

The admin-only `GET` and `PUT /admin/runtime-settings` endpoint returns saved overrides and effective local values. PUT replaces the whole document: use `null` for either field to restore its defaults. Unknown fields, partial policies and invalid ranges are rejected without modifying the saved document. System attempts are 1–10, timeout 0.05–86400 seconds, failure threshold 0–10000, cooldown 0–86400 seconds, and capacity 16 MiB–1 TiB (also at least one local reservation).

~~~json
{
  "usage_spool_max_bytes": 2147483648,
  "retry_policy": {
    "max_attempts": 1,
    "timeout_seconds": 600,
    "failure_threshold": 3,
    "cooldown_seconds": 0
  }
}
~~~

No new database table or production change is required. Upgrade all instances before using inherited templates: older binaries do not consume runtime settings and may reject templates without `retry_policy`. Before rollback, materialize explicit policies in inherited templates and align startup capacity with the intended limit. Unsettled billing files must be retained.
