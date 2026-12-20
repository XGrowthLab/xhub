"use client";

import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/cva.config";
import { TabsList } from "@/components/ui/tabs";

/** 月度模块的页签导航。label 为当前语言的无障碍分组名，children 为按权限筛选的页签，
 * primary 决定主导航或结果导航，actions 为可选的操作区。窄屏隐藏装饰图标并按可用宽度换行，保持所选项和可操作区完整。
 * 选中条跟随 Base UI 实测的位置和宽度，换行或切换语言后无需手算偏移。键盘切换和面板关联仍由外层 Tabs 管理。 */
export function MonthlyNavigation({
  label,
  primary = false,
  children,
  actions,
}: {
  label: string;
  primary?: boolean;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className={primary ? "min-w-0 border-b" : "flex min-w-0 flex-wrap items-center justify-between gap-3"}>
      <div className="min-w-0 max-w-full">
        <TabsList
          aria-label={label}
          variant={primary ? "line" : "default"}
          className={cn(
            "monthly-nav relative isolate max-w-full flex-wrap justify-start [&>button]:z-raised group-data-horizontal/tabs:h-auto [&>button]:flex-none sm:[&>button]:text-sm",
            primary
              ? [
                  "gap-x-3 gap-y-1 p-0 sm:gap-x-6 max-sm:[&>button>svg]:hidden",
                  "[&>button]:h-10 sm:[&>button]:h-12 [&>button]:px-1 [&>button]:text-[13px] [&>button]:text-muted-foreground",
                  "[&>button[data-active]]:font-semibold [&>button[data-active]]:text-sky-800 dark:[&>button[data-active]]:text-sky-300",
                  "[&>button]:after:rounded-full group-data-horizontal/tabs:[&>button]:after:bottom-0 [&>button:focus-visible]:ring-inset",
                ]
              : [
                  "gap-0.5 rounded-lg border bg-muted/60 p-1 [&>button]:h-[30px] [&>button]:px-1.5 sm:[&>button]:px-3",
                  "[&>button]:text-xs [&>button[data-active]]:bg-card [&>button[data-active]]:text-foreground",
                ],
          )}
        >
          {children}
          <BaseTabs.Indicator className="monthly-indicator" aria-hidden />
        </TabsList>
      </div>
      {actions && (
        <div className="flex max-w-full flex-wrap items-center gap-2 max-sm:[&>button]:text-xs">{actions}</div>
      )}
    </div>
  );
}

/** 统一月度填报、收集、审批、授权和额度的空结果。接收装饰图标、已翻译的标题、说明和可选操作，
 * 返回响应式空态。嵌在已有面板内时传入 embedded 共用边框与阴影；调用方先排除加载、失败及无权限操作。 */
export function MonthlyEmptyState({
  icon: Icon,
  embedded = false,
  title,
  description,
  action,
}: {
  icon: LucideIcon;
  embedded?: boolean;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col items-center px-5 py-9 text-center sm:py-12",
        !embedded && "rounded-2xl border bg-card shadow-sm",
      )}
    >
      <div className="mb-4 grid size-12 place-items-center rounded-2xl bg-sky-50 text-sky-700 ring-1 ring-inset ring-sky-100 dark:bg-sky-400/10 dark:text-sky-300 dark:ring-sky-300/15">
        <Icon aria-hidden className="size-6" strokeWidth={1.7} />
      </div>
      <p className="text-sm font-medium leading-6 text-muted-foreground">{title}</p>
      {description && <p className="mt-1.5 max-w-md text-sm leading-6 text-muted-foreground">{description}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

/** 额度概览和提额详情共用的指标栏。items 为按页面语言格式化的唯一标题和数值，
 * 保持传入顺序及精度。窄屏改为纵向，不计算或更改账单。 */
export function MonthlyMetrics({ items }: { items: { label: string; value: string }[] }) {
  return (
    <dl className="grid grid-cols-1 divide-y rounded-xl border bg-card text-sm sm:grid-cols-3 sm:divide-x sm:divide-y-0">
      {items.map(({ label, value }) => (
        <div key={label} className="min-w-0 px-5 py-3">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="mt-1 text-lg font-semibold tabular-nums [overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
