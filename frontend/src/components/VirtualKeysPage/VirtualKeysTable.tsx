"use client";
import { QuotaGuide } from "@/components/shared/QuotaGuide";

import { useKeyInfo } from "@/app/(dashboard)/hooks/keys/useKeyInfo";
import { useKeys } from "@/app/(dashboard)/hooks/keys/useKeys";
import { useOrganizations } from "@/app/(dashboard)/hooks/organizations/useOrganizations";
import { useAllTeams } from "@/app/(dashboard)/hooks/teams/useTeams";
import { DEBOUNCE_WAIT_MS } from "@/utils/debounceConstants";
import {
  DataTable,
  DataTableFilterDrawer,
  DataTableFilterField,
  DataTableToolbar,
} from "@/components/shared/DataTable";
import { SearchSelect } from "@/components/shared/SearchSelect";
import { PageHeader } from "@/components/shared/PageHeader";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useDebouncedValue } from "@tanstack/react-pacer/debouncer";
import { ColumnFiltersState, functionalUpdate, OnChangeFn, PaginationState, SortingState } from "@tanstack/react-table";
import { ArrowLeft, CircleAlert, KeyRound, RefreshCw } from "lucide-react";
import { createParser, parseAsInteger, parseAsString, parseAsStringLiteral, useQueryState, useQueryStates } from "nuqs";
import React, { useCallback, useMemo, useState } from "react";

import { KeyResponse, Team } from "../key_team_helpers/key_list";
import KeyInfoView from "../templates/key_info_view";
import { getKeyTableColumns, KEY_TABLE_HIDDEN_COLUMNS, KEY_TABLE_SORT_FIELDS } from "./keyTableColumns";
import { useT } from "@/i18n";

interface VirtualKeysTableProps {
  headerActions?: React.ReactNode;
}

const FILTER_COLUMNS = ["team_id", "org_id", "key_hash"] as const;
type FilterColumn = (typeof FILTER_COLUMNS)[number];

const FILTER_LABELS: Record<FilterColumn, string> = {
  team_id: "Team",
  org_id: "Organization",
  key_hash: "Key ID",
};

const DEFAULT_SORT_BY = "created_at";
const DEFAULT_SORT_ORDER = "desc";
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_PAGE = 100_000;

const boundedInteger = (min: number, max: number, fallback: number) =>
  createParser({
    parse: (value: string) => {
      const parsed = parseAsInteger.parse(value);
      return parsed === null ? null : Math.min(Math.max(parsed, min), max);
    },
    serialize: String,
  }).withDefault(fallback);

// The filters carry a prefix because /api-keys also takes team_id, key_alias and key_type
// as create-key prefills; an unprefixed filter would hijack those deep links.
const TABLE_STATE = {
  key_search: parseAsString.withDefault(""),
  sort_by: parseAsString.withDefault(DEFAULT_SORT_BY),
  sort_order: parseAsStringLiteral(["asc", "desc"] as const).withDefault(DEFAULT_SORT_ORDER),
  page: boundedInteger(1, MAX_PAGE, 1),
  page_size: boundedInteger(1, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE),
  filter_team: parseAsString.withDefault(""),
  filter_org: parseAsString.withDefault(""),
  filter_user: parseAsString.withDefault(""),
  filter_key_id: parseAsString.withDefault(""),
};

const toSortOrder = (active: SortingState[number]): "asc" | "desc" => (active.desc ? "desc" : "asc");

const filterValue = (filters: ColumnFiltersState, column: FilterColumn): string | null => {
  const value = filters.find((filter) => filter.id === column)?.value;
  return (typeof value === "string" ? value.trim() : "") || null;
};

/** 个人详情页根据 error 的结构化状态统一处理不存在和无权查看的密钥。
 * 兼容 HTTP 客户端的错误实例和普通拒绝对象；其他故障返回 false，允许用户原地重试。 */
function keyIsUnavailable(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  return error.status === 403 || error.status === 404;
}

/** 渲染我的虚拟密钥；headerActions 为创建操作，返回列表或详情。个人路由的查询强制本人范围，URL 筛选不能改变归属；分页及详情导航会更新 URL。
 * 团队或组织只有一个候选时隐藏多余筛选，已生效的条件仍可编辑；不改变现有查询范围和预算判断。
 * 详情 403 和 404 共用不可查看提示，临时读取失败允许原地重试；任何失败均不显示旧数据。 */
export function VirtualKeysTable({ headerActions }: VirtualKeysTableProps) {
  const t = useT();
  const { data: fetchedOrganizations } = useOrganizations();
  const organizations = useMemo(() => fetchedOrganizations ?? [], [fetchedOrganizations]);
  const { data: fetchedTeams } = useAllTeams();
  const allTeams = useMemo<Team[]>(() => fetchedTeams ?? [], [fetchedTeams]);

  const [selectedKeyId, setSelectedKeyId] = useQueryState("key", parseAsString.withOptions({ history: "push" }));
  const [tableState, setTableState] = useQueryStates(TABLE_STATE);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const searchInput = tableState.key_search;
  const [searchQuery] = useDebouncedValue(searchInput, { wait: DEBOUNCE_WAIT_MS });

  // A hand-edited sort_by the table cannot sort by would 400 at /key/list and leave the page loading.
  const sortBy = KEY_TABLE_SORT_FIELDS.includes(tableState.sort_by) ? tableState.sort_by : DEFAULT_SORT_BY;
  const sorting = useMemo<SortingState>(
    () => [{ id: sortBy, desc: tableState.sort_order === "desc" }],
    [sortBy, tableState.sort_order],
  );
  const tablePagination = useMemo<PaginationState>(
    () => ({ pageIndex: tableState.page - 1, pageSize: tableState.page_size }),
    [tableState.page, tableState.page_size],
  );
  const { filter_team, filter_org, filter_key_id } = tableState;
  const appliedFilters = useMemo(
    () => ({
      team_id: filter_team.trim(),
      org_id: filter_org.trim(),
      key_hash: filter_key_id.trim(),
    }),
    [filter_team, filter_org, filter_key_id],
  );
  const columnFilters = useMemo<ColumnFiltersState>(
    () =>
      FILTER_COLUMNS.filter((column) => appliedFilters[column]).map((column) => ({
        id: column,
        value: appliedFilters[column],
      })),
    [appliedFilters],
  );

  const keyListOptions = {
    scope: "personal" as const,
    teamID: appliedFilters.team_id || undefined,
    organizationID: appliedFilters.org_id || undefined,
    search: searchQuery.trim() || undefined,
    // 忽略旧链接中的 filter_user，归属只由后台会话决定。
    keyHash: appliedFilters.key_hash || undefined,
    sortBy,
    sortOrder: tableState.sort_order,
    expand: "user",
  };

  const {
    data: keys,
    isPending,
    isPlaceholderData,
    isFetching,
    refetch,
  } = useKeys(tablePagination.pageIndex + 1, tablePagination.pageSize, keyListOptions);

  const keyList = useMemo(() => keys?.keys ?? [], [keys]);
  const rowCount = keys?.total_count ?? 0;

  const handleSearchChange = useCallback(
    (value: string) => {
      void setTableState({ key_search: value || null, page: null });
    },
    [setTableState],
  );

  const handleSortingChange = useCallback<OnChangeFn<SortingState>>(
    (updaterOrValue) => {
      const active = functionalUpdate(updaterOrValue, sorting)[0];
      void setTableState({
        sort_by: active?.id ?? null,
        sort_order: active ? toSortOrder(active) : null,
        page: null,
      });
    },
    [sorting, setTableState],
  );

  const handleColumnFiltersChange = useCallback<OnChangeFn<ColumnFiltersState>>(
    (updaterOrValue) => {
      const next = functionalUpdate(updaterOrValue, columnFilters);
      const nextFilters = {
        filter_team: filterValue(next, "team_id"),
        filter_org: filterValue(next, "org_id"),
        filter_user: null,
        filter_key_id: filterValue(next, "key_hash"),
        page: null,
      };
      void setTableState(nextFilters);
    },
    [columnFilters, setTableState],
  );

  const handlePaginationChange = useCallback<OnChangeFn<PaginationState>>(
    (updaterOrValue) => {
      const next = functionalUpdate(updaterOrValue, tablePagination);
      void setTableState({ page: next.pageIndex + 1, page_size: next.pageSize });
    },
    [tablePagination, setTableState],
  );

  const columns = useMemo(
    () => getKeyTableColumns({ allTeams, organizations, onSelectKey: (key) => void setSelectedKeyId(key.token) }),
    [allTeams, organizations, setSelectedKeyId],
  );

  const {
    data: selectedKey,
    isError: selectedKeyLoadFailed,
    error: selectedKeyError,
    refetch: reloadSelectedKey,
  } = useKeyInfo(selectedKeyId, {
    // 列表不含实时预算占用，详情始终回读授权接口，不能用列表行掩盖待结算状态。
    enabled: Boolean(selectedKeyId),
    scope: "personal",
  });

  const teamOptions = useMemo(
    () =>
      allTeams.map((team) => ({
        label: team.team_alias || team.team_id,
        value: team.team_id,
        sublabel: team.team_alias ? team.team_id : undefined,
      })),
    [allTeams],
  );

  const orgOptions = useMemo(
    () =>
      organizations
        .filter((org) => org.organization_id)
        .map((org) => {
          const id = org.organization_id as string;
          return { label: org.organization_alias || id, value: id, sublabel: org.organization_alias ? id : undefined };
        }),
    [organizations],
  );

  /** 合并详情更新后的导航标识；参数 updated 为接口返回字段，返回无，供编辑和轮换回调使用。
   * 优先使用稳定 token_id，避免把响应中的遮罩前缀当作详情 ID；缺标识保持当前页面，切换标识时刷新列表。
   */
  const handleSelectedKeyDataUpdate = useCallback(
    (updated: Partial<KeyResponse>) => {
      const rotatedToken = updated.token_id ?? updated.token;
      if (!rotatedToken || rotatedToken === selectedKeyId) return;
      void setSelectedKeyId(rotatedToken, { history: "replace" });
      void refetch();
    },
    [refetch, selectedKeyId, setSelectedKeyId],
  );

  const formatFilterValue = useCallback(
    (columnId: string, value: unknown): string => {
      const raw = String(value);
      if (columnId === "team_id") {
        return allTeams.find((team) => team.team_id === raw)?.team_alias || raw;
      }
      if (columnId === "org_id") {
        return organizations.find((org) => org.organization_id === raw)?.organization_alias || raw;
      }
      return raw;
    },
    [allTeams, organizations],
  );

  if (selectedKeyId) {
    // 详情失败不能回退到没有预占字段的列表行，否则未知余额会被显示成零；重试成功才恢复编辑。
    if (selectedKeyLoadFailed) {
      // 管理 API 可能拒绝为普通对象。只取 HTTP 状态，不能通过错误正文泄露其他账号的信息。
      const unavailable = keyIsUnavailable(selectedKeyError);
      const Icon = unavailable ? KeyRound : CircleAlert;
      return (
        <div className="mx-auto mt-8 w-full max-w-lg rounded-xl border bg-card px-5 py-7 text-center shadow-sm sm:px-8" role="alert">
          <span className="mx-auto flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <Icon className="size-5" aria-hidden="true" />
          </span>
          <h2 className="mt-3 text-base font-semibold">
            {unavailable ? t("consoleDetails.keyUnavailable") : t("consoleDetails.detailsLoadTitle")}
          </h2>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">
            {unavailable ? t("consoleDetails.keyUnavailableHint") : t("consoleDetails.detailsLoadFailed")}
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            <Button variant={unavailable ? "default" : "outline"} onClick={() => void setSelectedKeyId(null)}>
              <ArrowLeft className="size-4" aria-hidden="true" />
              {t("keyEditor.back")}
            </Button>
            {!unavailable && (
              <Button onClick={() => void reloadSelectedKey()}>
                <RefreshCw className="size-4" aria-hidden="true" />
                {t("hardBudget.retry")}
              </Button>
            )}
          </div>
        </div>
      );
    }
    if (!selectedKey) {
      return <div className="p-4 text-sm text-muted-foreground">{t("pages.apiKeys.loadingKey")}</div>;
    }
    return (
      <div className="h-full min-h-0 w-full flex-1 overflow-hidden">
        <KeyInfoView
          key={selectedKeyId}
          keyId={selectedKeyId}
          onClose={() => void setSelectedKeyId(null)}
          keyData={selectedKey}
          teams={allTeams}
          onDelete={refetch}
          onKeyDataUpdate={handleSelectedKeyDataUpdate}
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6">
      <PageHeader
        icon={<KeyRound />}
        title={t("pages.apiKeys.title")}
        subtitle={t("pages.apiKeys.subtitle")}
        primaryAction={headerActions}
      />
      <QuotaGuide scope="key" />
      <DataTable
        data={keyList}
        columns={columns}
        getRowId={(row) => row.token}
        defaultColumnVisibility={KEY_TABLE_HIDDEN_COLUMNS}
        sortingMode="server"
        sorting={sorting}
        onSortingChange={handleSortingChange}
        paginationMode="server"
        pagination={tablePagination}
        onPaginationChange={handlePaginationChange}
        rowCount={rowCount}
        filterMode="server"
        columnFilters={columnFilters}
        onColumnFiltersChange={handleColumnFiltersChange}
        enableColumnResizing
        columnResizeMode="onChange"
        isLoading={isPending || isPlaceholderData}
        loadingMessage={t("Loading keys...")}
        noDataMessage={t("No keys found")}
        fillHeight
        size="compact"
        toolbar={(table) => (
          <>
            <DataTableToolbar
              table={table}
              searchValue={searchInput}
              onSearchChange={handleSearchChange}
              searchPlaceholder={t("pages.apiKeys.searchPlaceholder")}
              onRefresh={() => refetch?.()}
              isRefreshing={isFetching}
              onOpenFilters={() => setFiltersOpen(true)}
              filterLabels={FILTER_LABELS}
              formatFilterValue={formatFilterValue}
            />
            <DataTableFilterDrawer
              table={table}
              open={filtersOpen}
              onOpenChange={setFiltersOpen}
              title={t("consoleDetails.keyFilters")}
              description={t("consoleDetails.keyFiltersDescription")}
            >
              {({ get, set }) => (
                <>
                  {(teamOptions.length > 1 || appliedFilters.team_id) && (
                    <DataTableFilterField label={t("Team")}>
                      <SearchSelect
                        options={teamOptions}
                        value={(get("team_id") as string) || undefined}
                        onValueChange={(value) => set("team_id", value ?? undefined)}
                        placeholder={t("Select a team…")}
                        emptyText={t("No teams found")}
                      />
                    </DataTableFilterField>
                  )}
                  {(orgOptions.length > 1 || appliedFilters.org_id) && (
                    <DataTableFilterField label={t("Organization")}>
                      <SearchSelect
                        options={orgOptions}
                        value={(get("org_id") as string) || undefined}
                        onValueChange={(value) => set("org_id", value ?? undefined)}
                        placeholder={t("Select an organization…")}
                        emptyText={t("No organizations found")}
                      />
                    </DataTableFilterField>
                  )}
                  <DataTableFilterField label={t("Key ID")}>
                    <Input
                      aria-label={t("Key ID")}
                      value={(get("key_hash") as string) ?? ""}
                      onChange={(event) => set("key_hash", event.target.value)}
                      placeholder={t("Enter Key ID…")}
                    />
                  </DataTableFilterField>
                </>
              )}
            </DataTableFilterDrawer>
          </>
        )}
      />
    </div>
  );
}
