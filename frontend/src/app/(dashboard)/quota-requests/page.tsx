import { QuotaRoute } from "@/components/monthly_forms/QuotaRoute";

/** 个人申请和审批入口。无外部参数，页面仅选择任务，组织和具体资源由服务端逐次鉴权。 */
export default function RequestsPage() {
  return <QuotaRoute area="approvals" />;
}
