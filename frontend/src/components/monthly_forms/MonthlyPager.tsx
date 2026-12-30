"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useStudioText } from "./studio";

/** 对已经鉴权、排序的列表分页。传入行、每页数量及当前筛选标识，返回当前页及导航。
 * 审批和额度明细共用，切换筛选时回到首页，刷新后页数减少时立即回退到有效页，不更改原数组。 */
export function useMonthlyPage<T>(rows: T[], size: number, scope: string) {
  const { s } = useStudioText();
  const [cursor, set] = useState({ scope, page: 1 });
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const page = cursor.scope === scope ? Math.min(cursor.page, pages) : 1;
  if (scope !== cursor.scope || page !== cursor.page) set({ scope, page });
  return {
    items: rows.slice((page - 1) * size, page * size),
    pager: pages > 1 && (
      <nav aria-label={s("paging")} className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
        <span aria-live="polite" className="mr-auto text-sm tabular-nums text-muted-foreground">
          {s("pageInfo", { page, pages, n: rows.length })}
        </span>
        <Button
          size="sm"
          type="button"
          variant="outline"
          disabled={page === 1}
          onClick={() => set({ scope, page: page - 1 })}
        >
          {s("previousPage")}
        </Button>
        <Button
          size="sm"
          type="button"
          variant="outline"
          disabled={page === pages}
          onClick={() => set({ scope, page: page + 1 })}
        >
          {s("nextPage")}
        </Button>
      </nav>
    ),
  };
}
