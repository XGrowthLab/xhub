import { useQuery } from "@tanstack/react-query";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import { modelInfoCall } from "@/components/networking";
import { deploymentsFromInfo } from "@/components/route_templates/templateForm";

/** 供编辑和密钥预览共享已授权部署目录。传入会话及是否已展开，返回按当前用户及角色隔离的分页结果。
 * 未登录或预览未打开时不拉取目录。任一页失败时由调用方显示错误，避免展示残缺权重。 */
export default function useRouteTemplateCatalog(accessToken: string | null, enabled: boolean) {
  const { userId, userRole } = useAuthorized();
  return useQuery({
    queryKey: ["route-template-deployments", accessToken, userId, userRole],
    enabled: Boolean(enabled && accessToken && userId && userRole),
    retry: false,
    staleTime: 30_000,
    queryFn: async () => {
      const deployments: unknown[] = [];
      for (let page = 1; ; page++) {
        // 按部署分页，取齐同名模型的所有部署才允许在完整目录中选权重。
        const data = await modelInfoCall(accessToken!, userId!, userRole!, page, 200);
        deployments.push(...(data?.data ?? []));
        if (page >= (data?.total_pages ?? 1)) return deploymentsFromInfo(deployments);
      }
    },
  });
}
