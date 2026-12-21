"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import Teams from "@/components/Teams";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import { QuotaRoute } from "@/components/monthly_forms/QuotaRoute";
import { useT } from "@/i18n";

/** 团队目录和额度池共用团队路由。按查询参数决定挂载哪个任务，单独获授额度池权限时不加载团队目录、模型或密钥。 */
function TeamTask() {
  const { accessToken, userId, userRole, premiumUser } = useAuthorized();
  const query = useSearchParams();
  if (query?.has("pool")) return <QuotaRoute area="pools" />;
  return <Teams accessToken={accessToken} userID={userId} userRole={userRole} premiumUser={premiumUser ?? false} />;
}

/** 客户端获得团队查询定位之前只显示加载态，避免分享额度池链接时短暂展示目录。 */
export default function TeamsPage() {
  const t = useT();
  return (
    <Suspense
      fallback={
        <p role="status" className="p-4">
          {t("monthlyForms.loading")}
        </p>
      }
    >
      <TeamTask />
    </Suspense>
  );
}
