import { createApiClient } from "./client";
import { getAuthHeaderName, getAuthToken, getRequestBaseUrl } from "./runtime";

const client = createApiClient({ getBaseUrl: getRequestBaseUrl, getAuthHeaderName });
export type RuntimePolicy = {
  max_attempts: number;
  timeout_seconds: number;
  failure_threshold: number;
  cooldown_seconds: number;
};
export type RuntimeOverrides = { retry_policy: RuntimePolicy | null; usage_spool_max_bytes: number | null };
export type RuntimeSettingsState = {
  settings: RuntimeOverrides;
  stored: boolean;
  retry_policy: RuntimePolicy;
  spool: {
    enabled: boolean;
    available: boolean;
    max_bytes: number;
    record_bytes: number;
    max_entries: number;
    empty_capacity: number;
    source: "startup" | "system";
    status: { Pending: number; Reserved: number; Quarantined: number } | null;
  };
};

/** 读取系统覆盖及当前实例状态；管理页调用，无参数，失败由页面提供本地化说明。 */
export function getRuntimeSettings(): Promise<RuntimeSettingsState> {
  return client.get("/admin/runtime-settings", { accessToken: getAuthToken() });
}

/** 完整保存运行覆盖；null 表示恢复启动/内置默认，返回服务端确认值，不在失败时伪造成功。 */
export function saveRuntimeSettings(settings: RuntimeOverrides): Promise<RuntimeSettingsState> {
  return client.put("/admin/runtime-settings", { accessToken: getAuthToken(), body: settings });
}
