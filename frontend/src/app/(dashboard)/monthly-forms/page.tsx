"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useT } from "@/i18n";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import MonthlyFormsPanel from "@/components/monthly_forms/MonthlyFormsPanel";

/** 月度入口随Next客户端查询参数变化重新定位；会话或消息目标变化时卸载旧草稿，防止缓存路由停在旧页签。
 * 参数来自当前站内URL，具体组织、申请权限仍由面板向后台逐次验证，不从链接授予权限。 */
function MonthlyFormsRoute() {
  const { accessToken, userId } = useAuthorized();
  const params = useSearchParams();
  const search = params?.toString() ?? "";
  return (
    <MonthlyFormsPanel
      key={`${accessToken ?? ""}:${search}`}
      accessToken={accessToken}
      currentUserID={userId}
      initialSearch={search}
    />
  );
}

/** 静态导出等待客户端查询参数时的本地化占位；不读取旧会话内容或触发写请求。 */
function MonthlyFormsLoading() {
  const t = useT();
  return (
    <p role="status" className="p-6 text-sm text-muted-foreground">
      {t("monthlyForms.loading")}
    </p>
  );
}

/** 月度填报路由边界；Suspense兼容静态导出的useSearchParams，真实面板随消息深链和会话更新重新初始化。 */
export default function MonthlyFormsPage() {
  return (
    <Suspense fallback={<MonthlyFormsLoading />}>
      <MonthlyFormsRoute />
    </Suspense>
  );
}
