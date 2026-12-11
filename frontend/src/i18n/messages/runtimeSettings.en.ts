export const runtimeSettings = {
  "useDedicatedEndpoint": "Use Admin settings → Runtime settings to update these values.",
  "title": "Runtime settings",
  "description":
    "Configure gateway execution defaults. Changes apply to new requests; capacity is counted separately on each instance.",
  "loading": "Loading runtime settings…",
  "unavailable": "Runtime settings could not be loaded. Refresh and try again.",
  "saved": "Settings saved. New requests will use the updated configuration.",
  "saveFailed": "Could not save. Your draft is preserved. Check the values or try again later.",
  "invalid":
    "Enter complete settings within the allowed ranges. Capacity cannot be smaller than one request reservation.",
  "spool": "Billing log capacity",
  "spoolHint":
    "Reserve disk space for active requests and unsettled usage so paid calls can retain their billing records.",
  "enabled": "Billing log persistence is enabled on this instance.",
  "disabled":
    "Billing log persistence is disabled on this instance. Capacity settings have no effect until enabled through deployment configuration.",
  "unavailableSpool":
    "Billing storage is unavailable on this instance. Check the disk and startup configuration.",
  "useStartup": "Inherit instance startup capacity",
  "capacity": "Maximum reserved capacity (MiB)",
  "currentCapacity": "Saved effective capacity",
  "capacityValue": "{mib} MiB, up to about {count} concurrent requests with an empty queue",
  "source": "Capacity source",
  "startup": "Instance startup configuration or built-in default",
  "system": "System runtime settings",
  "capacityHint":
    "Each request reserves {mib} MiB; unsettled records also consume capacity. Reducing capacity limits new requests while existing requests finish. No billing records are deleted. Increasing this value does not add free disk space.",
  "policy": "Default execution policy",
  "policyHint":
    "Used when no template is bound or the template inherits defaults. Templates with explicit policies retain their own timeout, retries and cooldown.",
  "useBuiltin": "Use built-in execution defaults",
  "max_attempts": "Attempts per deployment (including first)",
  "timeout_seconds": "Upstream attempt timeout (seconds)",
  "failure_threshold": "Cooldown failure threshold (0 disables)",
  "cooldown_seconds": "Cooldown (seconds, 0 disables)",
  "timeoutHint":
    "Timeout applies to each upstream attempt. It cannot extend client, Nginx or Cloudflare timeouts. Retries may increase costs. Passive cooldown does not block a sole deployment.",
  "save": "Save runtime settings",
  "saving": "Saving…",
  "reset": "Restore startup and built-in defaults",
  "inherit": "Inherit system execution defaults",
  "templateHint":
    "For special workloads, disable inheritance and set this template’s timeout, retries and cooldown. Capacity always belongs to system settings.",
};
