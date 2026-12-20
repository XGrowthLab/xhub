"use client";
import ManualCycle from "@/components/budget_cycles/ManualCycle";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import StudioPanel from "./StudioPanel";
import { covers, useStudioText } from "./studio";
import type { MonthlyOrganization } from "./types";
type Scope = { org: MonthlyOrganization; token: string };

/** 在同一份方案中管理独立名单、日期和选项。可从新建方案对话框内打开，关闭后不重置上层已填字段。
 * 调用方按组织级动作传入资源类型，选择区间时只传回服务端给出的完整时间键，不能授予权限。 */
export function PlanResources({
  org,
  token,
  resource,
  close,
  select,
  picking,
  onPlan,
  survey,
}: {
  resource: "people" | "periods" | "options";
  close: () => void;
  select: (key: string) => void;
  picking?: boolean;
  survey?: boolean;
  onPlan?: (id: string) => void;
} & Scope) {
  const { s } = useStudioText();
  const schedule = resource === "periods";
  const people = resource === "people";
  const { title, help, permitted } = {
    people: { title: "managePeople", help: "peopleHelp", permitted: org.permissions.includes("form.write") },
    periods: { title: "managePeriods", help: "periodHelp", permitted: org.can_manage_roles },
    options: {
      title: "optionSet",
      help: "libraryHelp",
      permitted: covers(org, "cycle.confirm") || covers(org, "form.write"),
    },
  }[resource];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="monthly-surface max-h-[88dvh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{s(title)}</DialogTitle>
          <DialogDescription>{s(help)}</DialogDescription>
        </DialogHeader>
        {!permitted && <p role="alert">{s("denied")}</p>}
        {permitted && schedule && <ManualCycle accessToken={token} org={org.id} onCollect={select} picking={picking} />}
        {permitted && !schedule && (
          <StudioPanel
            mode={people ? "people" : "plans"}
            onPlanSaved={onPlan}
            survey={survey}
            org={org}
            accessToken={token}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
