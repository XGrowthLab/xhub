"use client";
import { planApprovalKinds } from "./DraftTemplates";
import { ChoiceName, displayChoices, PlanAudience, PlanBadges } from "./PlanPresentation";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layers3, Plus, ArrowRight } from "lucide-react";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { box, hint, useStudioText, latestTemplates, type Template } from "./studio";
import type { MonthlyOrganization } from "./types";

/** 方案库只读授权后的最新组合。操作分别打开模板编辑器和独立草稿，使用时在当前方案核对名单，空列表可从头创建。 */
export function BundleShelf({
  org,
  token,
  options,
  compose,
  use: startForm,
}: {
  org: MonthlyOrganization;
  token: string;
  options?: () => void;
  compose: (item?: Template) => void;
  use: (item: Template) => void;
}) {
  const { s, money } = useStudioText();
  const [text, search] = useState("");
  const query = useQuery({
    queryKey: ["cycle-studio", token, org.id],
    queryFn: () => monthlyAPI.studio(token, org.id),
    retry: false,
  });
  const list = latestTemplates(query.data?.templates ?? [], "bundle");
  const visible = list.filter(
    (t) => t.spec.bundle && (t.name + " " + t.spec.bundle.title).toLowerCase().includes(text.trim().toLowerCase()),
  );
  return (
    <section className={box}>
      <header className="flex flex-wrap items-center gap-3">
        <h3 className="flex flex-1 items-center gap-2 min-w-36 text-base font-semibold">
          <Layers3 size={18} className="text-primary" />
          {s("savedTemplates")}
          <span className={hint}>{list.length}</span>
        </h3>
        {options && (
          <Button variant="outline" onClick={options}>
            {s("optionSet")}
          </Button>
        )}
        <Button onClick={() => compose()}>
          <Plus />
          {s("newReusable")}
        </Button>
      </header>
      {query.isLoading && (
        <p role="status" className={hint}>
          {s("loading")}
        </p>
      )}
      {query.isError ? (
        <>
          <MonthlyErrorNotice error={query.error} />
          <Button variant="outline" onClick={() => query.refetch()}>
            {s("refresh")}
          </Button>
        </>
      ) : null}
      {!!list.length && (
        <Input
          type="search"
          className="max-w-sm"
          aria-label={s("findBundle")}
          placeholder={s("findBundle")}
          value={text}
          onChange={(e) => search(e.target.value)}
        />
      )}
      {query.data && !visible.length && (
        <div className="rounded-xl border border-dashed py-10 px-6 text-center text-sm leading-6 text-muted-foreground">
          {s(list.length ? "bundleNone" : "bundleEmpty")}
        </div>
      )}
      <div className="divide-y">
        {visible.map((t) => {
          const b = t.spec.bundle!;
          const choices = displayChoices(b.options);
          const routes = planApprovalKinds(query.data).map((kind) => {
            const id = b.approvals?.[kind]?.template;
            const flow = query.data?.templates.find((k) => k.kind === "flow" && k.id === id);
            return { kind, name: id ? flow?.name ?? s("noRule") : s("inheritRules") };
          });
          return (
            <article key={t.id} className="flex flex-wrap items-center justify-between gap-4 py-5">
              <div className="min-w-56 flex-1 space-y-2.5 text-sm">
                <div className="flex gap-3 flex-wrap items-center">
                  <b className="text-base break-all">{t.name}</b>
                  <PlanBadges linked={!!b.plan_id} />
                </div>
                {b.title !== t.name && (
                  <div className="flex flex-wrap items-baseline gap-2 break-words">
                    <span className="text-muted-foreground">{s("questionLabel")}</span>
                    {b.title}
                  </div>
                )}
                <PlanAudience org={org} form={{ ...b, status: "draft" }} />
                <ul className="flex flex-wrap gap-2">
                  {b.options.map((o, i) => (
                    <li key={o.id} className="inline-flex items-center gap-2 rounded-lg border px-2 py-1.5">
                      <ChoiceName choice={choices[i]} />
                      {b.plan_id && o.amount_usd != null && (
                        <strong className="tabular-nums">{money(o.amount_usd)}</strong>
                      )}
                      {o.id === b.default_option_id && (
                        <span className="rounded bg-emerald-500/10 px-2 py-1 text-xs font-medium text-emerald-800 dark:text-emerald-300">
                          {s("bundleDefault")}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {b.plan_id && (
                  <dl className="flex flex-wrap gap-x-6 gap-y-1.5">
                    {routes.map((r) => (
                      <div key={r.kind} className="flex flex-wrap items-center gap-2">
                        <dt className="text-muted-foreground">{s(r.kind)}</dt>
                        <dd className="font-medium">{r.name}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => compose(t)}>
                  {s("reviseBundle")}
                </Button>
                <Button onClick={() => startForm(t)}>
                  {s("prepareForm")}
                  <ArrowRight />
                </Button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
