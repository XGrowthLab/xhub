"use client";
import { useStudioText, reviewerKind, hint, type Template, type Step, type Operations } from "./studio";

/** 计算切换流程时实际变化的节点，保留审批顺序，增删节点、审批人变化均需显式核实。 */
export function changedSteps(old: Step[], next: Step[]) {
  const size = Math.max(old.length, next.length);
  return Array.from({ length: size }, (_, i) => i).filter((i) => JSON.stringify(old[i]) !== JSON.stringify(next[i]));
}

/** 关联前并排显示原路径和目标路径。仅展现当前管理员已获授权的成员信息，失效账号使用不可用提示。 */
export function FlowDifference({ before, after, org }: { before: Template; after: Template; org: Operations["org"] }) {
  const { s } = useStudioText();
  const changed = changedSteps(before.spec.steps ?? [], after.spec.steps ?? []);
  const people = new Map((org.members ?? []).map((m) => [m.id, m.name || m.email]));
  /** 只从当前组织目录解析姓名，不请求或拼出其他成员的资料。 */
  const names = (ids: string[]) => ids.map((id) => people.get(id) || s("unavailable")).join(" / ");
  return (
    <section className="space-y-3 rounded-xl border p-4" aria-label={s("flowDelta")}>
      <h4 className="font-semibold">
        {s("flowDelta")}{" "}
        <span className="ml-2 rounded-md bg-muted px-2 py-1 text-sm font-medium">
          {s("stepChanges", { n: changed.length })}
        </span>
      </h4>
      <div className="grid gap-3 sm:grid-cols-2">
        {[before, after].map((flow, i) => (
          <div className="min-w-0 space-y-2" key={flow.id}>
            <div className="font-medium">
              <span className="mr-2 text-sm text-muted-foreground">{s(i ? "newPath" : "oldPath")}</span>
              <strong>{flow.name}</strong>
            </div>
            {flow.spec.steps?.map((step, j) => (
              <div
                key={j}
                className={
                  "space-y-1 break-words rounded-lg px-3 py-2 text-sm " +
                  (changed.includes(j) ? "bg-primary/10" : "bg-muted/40")
                }
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="grid size-6 place-items-center rounded-full bg-primary/10 text-primary">
                    {j + 1}
                  </span>
                  <strong>{step.name}</strong>
                  <span className="rounded-md bg-muted px-2 py-1 text-xs font-medium">{s(step.mode)}</span>
                </div>
                <p>
                  {reviewerKind(step) === "named"
                    ? names(step.reviewers ?? [])
                    : s(step.org_admin ? "credits.orgAdmin" : "credits.lead")}
                </p>
              </div>
            ))}
          </div>
        ))}
      </div>
      <p className={hint}>{s("flowTip")}</p>
    </section>
  );
}
