import { QuotaRoute } from "@/components/monthly_forms/QuotaRoute";

/** 个人填报入口。无外部参数，页面仅选择任务，组织和具体资源由服务端逐次鉴权。 */
export default function PersonalPage() {
  return <QuotaRoute area="mine" />;
}
