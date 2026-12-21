import { QuotaRoute } from "@/components/monthly_forms/QuotaRoute";

/** 方案管理入口。无外部参数，页面仅选择任务，组织和具体资源由服务端逐次鉴权。 */
export default function PlansPage() {
  return <QuotaRoute area="plans" />;
}
