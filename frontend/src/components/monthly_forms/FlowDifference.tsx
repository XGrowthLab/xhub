"use client";
import { useStudioText, hint, type Template, type Step, type Operations } from "./studio";

/** 计算切换流程时实际变化的节点，保留审批顺序，增删节点和条件、人员、抄送变化均需显式核实。 */
export function changedSteps(old: Step[], next: Step[]) {
  const size = Math.max(old.length, next.length);
  return Array.from({ length: size }, (_, i) => i).filter((i) => JSON.stringify(old[i]) !== JSON.stringify(next[i]));
}

/** 关联前并排显示原路径和目标路径。仅展现当前管理员已获授权的成员信息，失效账号使用不可用提示。 */
export function FlowDifference({ before, after, org }: { before: Template; after: Template; org: Operations["org"] }) {
  const { s, money } = useStudioText();
  const changed = changedSteps(before.spec.steps ?? [], after.spec.steps ?? []);
  const people = new Map((org.members ?? []).map((m) => [m.id, m.name || m.email]));
  /** 只从当前组织目录解析姓名，不请求或拼出其他成员的资料。 */
  const names = (ids: string[]) => ids.map((id) => people.get(id) || s("unavailable")).join(" / ");
  return (
    <section className="space-y-3 rounded-xl border p-4" aria-label={s("flowDelta")}>
      <h4 className="font-semibold">
        {s("flowDelta")} · {s("stepChanges", { n: changed.length })}
      </h4>
      <div className="grid gap-3 sm:grid-cols-2">
        {[before, after].map((flow, i) => (
          <div className="min-w-0 space-y-2" key={flow.id}>
            <div className="font-medium">
              {s(i ? "newPath" : "oldPath")} · {flow.name} v{flow.version}
            </div>
            {flow.spec.steps?.map((step, j) => (
              <div
                key={j}
                className={
                  "space-y-1 break-words rounded-lg px-3 py-2 text-sm " +
                  (changed.includes(j) ? "bg-primary/10" : "bg-muted/40")
                }
              >
                <b>
                  {j + 1} · {step.name} · {s(step.mode)}
                </b>
                <p>{step.lead ? s("lead") : names(step.reviewers ?? [])}</p>
                {step.threshold > 0 && <p>{s("whenAtLeast", { value: money(step.threshold) })}</p>}
                {step.reimbursement && <p>{s("reimbursement")}</p>}
                {step.cc?.length > 0 && (
                  <p>
                    {s("cc")} · {names(step.cc)} · {s("at_" + (step.notify || "enter"))}
                  </p>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
      <p className={hint}>{s("flowTip")}</p>
    </section>
  );
}
