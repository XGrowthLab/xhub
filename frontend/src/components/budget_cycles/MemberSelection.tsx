"use client";

import { useState } from "react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { BudgetCycleMember } from "./types";
import type { BudgetCycleDraft } from "./state";

/** 周期成员名单与单独金额编辑；接收授权成员、草稿和变更回调，返回带搜索提示的分页名单。
 * 所有选择显式发生，空覆盖继承默认值，取消成员会同时删除其覆盖；不把展示列表当成后台授权。 */
export default function MemberSelection({
  members,
  draft,
  onChange,
  disabled,
}: {
  members: BudgetCycleMember[];
  draft: BudgetCycleDraft;
  onChange: (draft: BudgetCycleDraft) => void;
  disabled: boolean;
}) {
  const t = useT();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const query = search.trim().toLocaleLowerCase();
  const filtered = members.filter((member) =>
    `${member.name} ${member.email} ${member.team_name ?? ""} ${member.id}`.toLocaleLowerCase().includes(query),
  );
  const pages = Math.max(1, Math.ceil(filtered.length / 20));
  const current = Math.min(page, pages - 1);
  const available = new Set(members.map((member) => member.id));
  const missing = draft.userIDs.filter((id) => !available.has(id));
  const selectedAll = [...new Set([...draft.userIDs, ...filtered.map((member) => member.id)])];

  /** 切换一名员工；参数为成员编号及选中状态，返回无值，取消时同时移除该员工的金额覆盖。 */
  const select = (id: string, checked: boolean) => {
    const overrides = { ...draft.overrides };
    if (!checked) delete overrides[id];
    onChange({
      ...draft,
      userIDs: checked ? [...draft.userIDs, id] : draft.userIDs.filter((value) => value !== id),
      overrides,
    });
  };

  return (
    <fieldset disabled={disabled} className="space-y-3">
      <legend className="mb-2 text-sm font-semibold">{t("budgetCycles.members")}</legend>
      <p className="text-sm text-muted-foreground">{t("budgetCycles.overrideHint")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="min-w-0 flex-auto basis-56 sm:max-w-md"
          placeholder={t("budgetCycles.searchMembers")}
          aria-label={t("budgetCycles.searchMembers")}
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(0);
          }}
        />
        <Button
          variant="outline"
          type="button"
          disabled={disabled || !filtered.length || selectedAll.length > 1000}
          onClick={() => onChange({ ...draft, userIDs: selectedAll })}
        >
          {t("budgetCycles.chooseAll", { count: filtered.length })}
        </Button>
        <Button
          variant="ghost"
          type="button"
          disabled={disabled || !draft.userIDs.length}
          onClick={() => onChange({ ...draft, userIDs: [], overrides: {} })}
        >
          {t("budgetCycles.clearMembers")}
        </Button>
      </div>
      <p className="text-sm font-medium" role="status">
        {t("budgetCycles.selectedCount", { count: draft.userIDs.length })}
      </p>
      {missing.map((id) => (
        <div
          key={id}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 p-3 text-sm"
        >
          <p>{t("budgetCycles.missingMember", { id })}</p>
          <Button
            type="button"
            variant="outline"
            aria-label={t("budgetCycles.removeMember", { id })}
            onClick={() => select(id, false)}
          >
            {t("budgetCycles.remove")}
          </Button>
        </div>
      ))}
      <div className="divide-y rounded-xl border">
        {filtered.slice(current * 20, current * 20 + 20).map((member) => {
          const name = member.name || member.email || member.id;
          const checked = draft.userIDs.includes(member.id);
          return (
            <div key={member.id} className="grid gap-3 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(12rem,18rem)]">
              <label className="flex min-w-0 items-center gap-3">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={checked}
                  aria-label={t("budgetCycles.selectMember", { name })}
                  onChange={(event) => select(member.id, event.target.checked)}
                />
                <span className="min-w-0">
                  <span className="block break-words text-sm font-medium">{name}</span>
                  <span className="block break-all text-xs text-muted-foreground">
                    {member.team_name && <>{member.team_name} · </>}
                    {member.email || member.id}
                  </span>
                </span>
              </label>
              <Input
                type="number"
                min="0"
                max="1000000000000"
                step="0.01"
                disabled={!checked || disabled}
                value={draft.overrides[member.id] ?? ""}
                placeholder={t("budgetCycles.inherit")}
                aria-label={t("budgetCycles.override", { name })}
                onChange={(event) =>
                  onChange({ ...draft, overrides: { ...draft.overrides, [member.id]: event.target.value } })
                }
              />
            </div>
          );
        })}
        {!filtered.length && (
          <p className="p-5 text-center text-sm text-muted-foreground">{t("budgetCycles.noMembers")}</p>
        )}
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-sm">
          <span>
            {current + 1} / {pages}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || current === 0}
            onClick={() => setPage(current - 1)}
          >
            {t("budgetCycles.previous")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || current + 1 >= pages}
            onClick={() => setPage(current + 1)}
          >
            {t("budgetCycles.next")}
          </Button>
        </div>
      )}
    </fieldset>
  );
}
