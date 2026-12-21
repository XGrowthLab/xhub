"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import { useT } from "@/i18n";
import MonthlyFormsPanel from "./MonthlyFormsPanel";
import { quotaHref, type QuotaArea } from "./quotaAccess";

/** 把用户主动选择的组织与单据写入当前任务的站内地址。方案从列表进入详情时保留一次浏览器返回，其余切换只替换定位。
 * 不写草稿、人员或金额。异步保存返回时若页面已切换，不能将用户带回旧任务；旧消息的额外参数不会被沿用。 */
export function locateQuota(area: QuotaArea, org: string, form?: string) {
  const url = quotaHref(area, org, form);
  if (window.location.pathname.replace(/\/$/, "") !== url.split("?")[0]) return;
  const previous = new URLSearchParams(window.location.search);
  if (area === "plans" && form && !previous.has("form_id")) {
    window.history.pushState({ quotaList: org }, "", url);
  } else if (area === "plans" && form === "" && window.history.state?.quotaList === org) {
    window.history.back();
  } else {
    window.history.replaceState(null, "", url);
  }
}

/** 将页面固定任务和查询定位传给业务组件。个人与方案使用可分享的定位，组织和身份切换卸载名单，返回原组织的列表保留筛选。 */
function QuotaContent({ area }: { area: QuotaArea }) {
  const { accessToken, userId } = useAuthorized();
  const search = useSearchParams()?.toString() ?? "";
  const shared = area === "plans" || (area === "mine" && new URLSearchParams(search).get("view") !== "approvals");
  return (
    <MonthlyFormsPanel
      key={JSON.stringify([accessToken, area, shared ? null : search])}
      area={area}
      accessToken={accessToken}
      currentUserID={userId}
      initialSearch={search}
      locate={shared ? (org, form) => locateQuota(area, org, form) : undefined}
    />
  );
}

/** 封装 Next 静态构建所需的查询边界；页面传入任务，查询未就绪时只展示本地化加载提示。 */
export function QuotaRoute({ area }: { area: QuotaArea }) {
  const t = useT();
  return (
    <Suspense
      fallback={
        <p role="status" className="p-6 text-sm text-muted-foreground">
          {t("monthlyForms.loading")}
        </p>
      }
    >
      <QuotaContent area={area} />
    </Suspense>
  );
}
