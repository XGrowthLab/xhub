"use client";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import { CAPABILITIES, useSessionIdentity } from "@/app/(dashboard)/hooks/sessionIdentity/useSessionIdentity";
import ReconciliationPanel from "@/components/reconciliation/ReconciliationPanel";
import { useT } from "@/i18n";

/** 平台管理对账入口；从服务端能力判断访问权限，仅向管理员呈现来源和账单。
 * 无参数，返回页面；未授权不发对账请求，后端仍独立鉴权。 */
export default function ReconciliationPage() {
  const { accessToken, isViewOnly } = useAuthorized();
  const { data, isLoading } = useSessionIdentity();
  const t = useT();
  if (isLoading) return <p role="status">{t("reconciliation.loading")}</p>;
  if (!accessToken || isViewOnly || !data?.capabilities.includes(CAPABILITIES.platformAdmin))
    return <p role="alert">{t("reconciliation.errors.forbidden")}</p>;
  return <ReconciliationPanel accessToken={accessToken} />;
}
