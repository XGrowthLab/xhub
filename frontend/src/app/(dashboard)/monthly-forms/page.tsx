"use client";

import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import MonthlyFormsPanel from "@/components/monthly_forms/MonthlyFormsPanel";

/** 月度填报路由入口；读取已登录会话，返回统一填报与管理页面，具体权限由后台逐次校验，无直接写入副作用。 */
export default function MonthlyFormsPage() {
  const { accessToken, userId } = useAuthorized();
  return <MonthlyFormsPanel accessToken={accessToken} currentUserID={userId} />;
}
