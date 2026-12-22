import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

/** 为运行和更新页提供同一张设置卡。标题标识用于关联可访问名称，图标仅用于辨识。
 * 右侧操作和状态均由调用方提供，窄屏自动换行，不持有草稿或触发网络操作。 */
export function SettingsPanel({
  id,
  icon: Icon,
  title,
  description,
  action,
  badge,
  children,
}: {
  id: string;
  icon: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card aria-labelledby={id} className="min-w-0 gap-4 [--card-spacing:--spacing(4)] sm:[--card-spacing:--spacing(5)]">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-[1_1_18rem] items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
            <Icon aria-hidden className="size-5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={id} className="text-base font-semibold">
                {title}
              </h3>
              {badge}
            </div>
            <p className="mt-1 text-sm text-muted-foreground">{description}</p>
          </div>
        </div>
        {action}
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">{children}</CardContent>
    </Card>
  );
}

/** 将本地化标签与已生效的值按顺序组成概览，首项为主要指标。
 * 两个管理页各传三项；长版本号允许折行，窄屏按行展示。仅渲染，不计算业务值。 */
export function SettingsSummary({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="grid divide-y rounded-lg bg-muted/50 px-4 sm:grid-cols-3 sm:divide-x sm:divide-y-0 sm:px-0 sm:py-4">
      {items.map(([label, value]) => (
        <div key={label} className="flex min-w-0 items-center justify-between gap-2 py-3 sm:block sm:px-5 sm:py-0">
          <dt className="text-sm text-muted-foreground">{label}</dt>
          <dd className="min-w-0 text-right text-base font-semibold tabular-nums [overflow-wrap:anywhere] sm:mt-1 sm:text-left sm:text-lg">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
