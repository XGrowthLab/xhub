"use client";

import { useMemo } from "react";
import { isProxyAdminRole } from "@/utils/roles";
import { useAuth } from "@/contexts/AuthContext";
import { checkTokenValidity, decodeToken } from "@/utils/jwtUtils";

/** 从同一个有效登录令牌派生消息会话；无有效用户或凭据时返回空。
 * 每次换会话隔离在途响应；市场分类入口依据令牌角色展示，实际数据权限由后端实时检查。 */
export function useNotificationSession() {
  const { token } = useAuth();
  return useMemo(() => {
    if (!token || !checkTokenValidity(token)) return null;
    const decoded = decodeToken(token);
    if (typeof decoded?.user_id !== "string" || !decoded.user_id || typeof decoded?.key !== "string" || !decoded.key)
      return null;
    return {
      scope: Symbol("notification-session"),
      accessToken: decoded.key,
      userId: decoded.user_id,
      showMarket: isProxyAdminRole(decoded.user_role ?? ""),
    };
  }, [token]);
}
