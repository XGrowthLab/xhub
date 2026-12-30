import { MonthlyNavIcon } from "./notifications/MonthlyNavIcon";
import {
  canOpenPermissions,
  canOpenPlans,
  canOpenPools,
  quotaHref,
  useQuotaNavigation,
} from "./monthly_forms/quotaAccess";
import { useTeams } from "@/app/(dashboard)/hooks/teams/useTeams";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import useIsOrgAdmin from "@/app/(dashboard)/hooks/useIsOrgAdmin";
import { useLogout } from "@/app/(dashboard)/hooks/useLogout";
import { useTheme } from "@/contexts/ThemeContext";
import { XHubMark } from "@/components/console/XHubMark";
import { Button } from "@/components/ui/button";
import {
  Sidebar,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarSeparator,
  sidebarMenuButtonVariants,
} from "@/components/shared/Sidebar";
import {
  Activity,
  BarChart3,
  Boxes,
  Building2,
  ClipboardList,
  Inbox,
  Layers3,
  ChevronRight,
  ExternalLink,
  Folder,
  HeartPulse,
  KeyRound,
  Lock,
  Network,
  PanelLeftClose,
  Tags,
  PanelLeftOpen,
  PlayCircle,
  Waypoints,
  Shield,
  UserRoundCog,
  ScrollText,
  Scale,
  User,
  Users,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { cn } from "@/lib/cva.config";
import { useSessionIdentity, CAPABILITIES } from "@/app/(dashboard)/hooks/sessionIdentity/useSessionIdentity";
import BetaBadge from "./BetaBadge";
import SidebarAccountMenu from "./SidebarAccountMenu/SidebarAccountMenu";
import SidebarUsageCard from "./SidebarUsageCard";
import { routeSegmentForPathname, uiHref } from "@/utils/uiHref";
import { useT, t as tRuntime, type TFunction } from "@/i18n";

const ICON = { strokeWidth: 1.75 } as const;

const LOGO_CLASS_NAME = "h-7 w-auto max-w-[150px] object-contain group-data-[collapsed=true]/sidebar:w-7";

interface SidebarProps {
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  enabledPagesInternalUsers?: string[] | null;
  enableProjectsUI?: boolean;
  disableAgentsForInternalUsers?: boolean;
  allowAgentsForTeamAdmins?: boolean;
  disableVectorStoresForInternalUsers?: boolean;
  allowVectorStoresForTeamAdmins?: boolean;
}

interface MenuItem {
  key: string;
  page: string;
  route?: string;
  label: string;
  beta?: boolean;
  roles?: string[];
  children?: MenuItem[];
  icon?: React.ReactNode;
  external_url?: string;
}

interface MenuGroup {
  groupLabel: string;
  items: MenuItem[];
  /** 组内默认仅平台管理员可见。方案和授权两个入口需按后端下发的独立业务权限另行判断。 */
  requiresPlatformAdmin?: boolean;
}

// Menu groups organized by category - defined outside component for export.
// Shape (key/page/label/roles/children) is consumed by page_utils.ts; only the
// icons changed to lucide as part of the sidebar redesign.
const menuGroups: MenuGroup[] = [
  {
    // Everything a signed-in person owns, whatever their role: their own keys,
    // their own model access, and the playground.
    groupLabel: "nav.groups.mine",
    items: [
      { key: "api-keys", page: "api-keys", label: "nav.apiKeys", icon: <KeyRound {...ICON} /> },
      { key: "monthly-forms", page: "monthly-forms", label: "monthlyForms.mine", icon: <MonthlyNavIcon section="mine"><ClipboardList {...ICON} /></MonthlyNavIcon> },
      {
        key: "quota-requests",
        page: "quota-requests",
        label: "monthlyForms.studio.requests",
        icon: <MonthlyNavIcon section="approvals"><Inbox {...ICON} /></MonthlyNavIcon>,
      },
      {
        key: "my-models",
        page: "my-models",
        route: "mine-models",
        label: "nav.myModels",
        icon: <Boxes {...ICON} />,
      },
      {
        key: "llm-playground",
        page: "llm-playground",
        route: "playground",
        label: "nav.playground",
        icon: <PlayCircle {...ICON} />,
      },
    ],
  },
  {
    // Usage, logs and guardrail outcomes. The pages are visible to everyone and
    // the server narrows each answer to what the caller may see: a member gets
    // their own rows, a team administrator their team's, an administrator all.
    groupLabel: "nav.groups.observability",
    items: [
      { key: "new_usage", page: "new_usage", route: "usage", label: "nav.usage", icon: <BarChart3 {...ICON} /> },
      { key: "logs", page: "logs", label: "nav.logs", icon: <Activity {...ICON} /> },
      { key: "model-monitor", page: "model-monitor", label: "nav.modelMonitor", icon: <BarChart3 {...ICON} /> },
      {
        key: "guardrails-monitor",
        page: "guardrails-monitor",
        label: "nav.guardrailsMonitor",
        icon: <HeartPulse {...ICON} />,
      },
    ],
  },
  {
    // Teams, projects, organizations and users are the same pages for every
    // signed-in person. The server narrows each list: a platform administrator
    // sees all of it, an organization administrator the organization, a team
    // administrator the team, and everyone else only what is theirs.
    groupLabel: "nav.groups.team",
    items: [
      { key: "teams", page: "teams", label: "nav.teams", icon: <Users {...ICON} /> },
      {
        key: "quota-plans",
        page: "quota-plans",
        label: "monthlyForms.studio.planLibrary",
        icon: <Layers3 {...ICON} />,
      },
      { key: "projects", page: "projects", label: "nav.projects", icon: <Folder {...ICON} /> },
      { key: "organizations", page: "organizations", label: "nav.organizations", icon: <Building2 {...ICON} /> },
      { key: "users", page: "users", label: "nav.users", icon: <User {...ICON} /> },
    ],
  },
  {
    // 保留组织授权和审批模板配置，拥有对应授权不继承分组下的其他平台能力。
    groupLabel: "nav.groups.platform",
    requiresPlatformAdmin: true,
    items: [
      {
        key: "platform-permissions",
        page: "platform-permissions",
        label: "monthlyForms.studio.platform",
        icon: <UserRoundCog {...ICON} />,
      },
      {
        key: "models",
        page: "models",
        route: "models-and-endpoints",
        label: "nav.models",
        icon: <Network {...ICON} />,
      },
      { key: "model-providers", page: "model-providers", label: "nav.modelProviders", icon: <Building2 {...ICON} /> },
      { key: "audit-logs", page: "audit-logs", label: "nav.auditLogs", icon: <ScrollText {...ICON} /> },
      { key: "reconciliation", page: "reconciliation", label: "reconciliation.title", icon: <Scale {...ICON} /> },
      { key: "price-data", page: "price-data", label: "nav.priceData", icon: <Tags {...ICON} /> },
      { key: "guardrails", page: "guardrails", label: "nav.guardrails", icon: <Shield {...ICON} /> },
    ],
  },
  {
    groupLabel: "nav.groups.settings",
    requiresPlatformAdmin: true,
    items: [
      { key: "route-templates", page: "route-templates", label: "nav.routeTemplates", icon: <Waypoints {...ICON} /> },
      { key: "admin-panel", page: "admin-panel", label: "nav.adminPanel", icon: <Lock {...ICON} /> },
    ],
  },
];

const HOME_ROUTE = "api-keys";

const routeOf = (item: MenuItem): string => item.route ?? item.page;

const routeForPathname = (pathname: string): string => routeSegmentForPathname(pathname) || HOME_ROUTE;

const findParentKey = (route: string): string | null => {
  for (const group of menuGroups) {
    for (const item of group.items) {
      if (item.children?.some((c) => routeOf(c) === route)) return item.key;
    }
  }
  return null;
};

/** 按实际路由定位导航项；消息中心等菜单外页面返回空，避免错误高亮首页。 */
const findMenuItemKey = (route: string): string | null => {
  for (const group of menuGroups) {
    for (const item of group.items) {
      if (routeOf(item) === route) return item.key;
      const child = item.children?.find((c) => routeOf(c) === route);
      if (child) return child.key;
    }
  }
  return null;
};

const prettify = (key: string): string =>
  key
    .split(/[-_]/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

const labelText = (item: MenuItem, t: TFunction = tRuntime): string => t(item.label);

const itemLabel = (item: MenuItem, t: TFunction) => (
  <span className="flex flex-1 items-center gap-2 truncate group-data-[collapsed=true]/sidebar:hidden">
    {labelText(item, t)}
    {item.beta ? <BetaBadge /> : null}
  </span>
);

// Breadcrumb ("Section" / "Page") for the top bar, derived from the same nav config.
export const getBreadcrumb = (pathname: string, t: TFunction = tRuntime): { section: string | null; title: string } => {
  const route = routeForPathname(pathname);
  if (route === "message-center") return { section: null, title: t("notifications.title") };
  for (const group of menuGroups) {
    for (const item of group.items) {
      const section = t(group.groupLabel);
      if (routeOf(item) === route) return { section, title: labelText(item, t) };
      const child = item.children?.find((c) => routeOf(c) === route);
      if (child) return { section, title: labelText(child, t) };
    }
  }
  return { section: null, title: prettify(route) };
};

/** 渲染工作区导航及品牌；参数控制折叠和既有入口，权限仍由会话能力决定。
 * 未配置自定义品牌时展示 XHub 原创标记；内部构建版本不作为用户导航内容。 */
const Sidebar_: React.FC<SidebarProps> = ({
  collapsed = false,
  onToggleCollapsed,
  enabledPagesInternalUsers,
  enableProjectsUI,
  disableAgentsForInternalUsers,
  allowAgentsForTeamAdmins,
  disableVectorStoresForInternalUsers,
  allowVectorStoresForTeamAdmins,
}) => {
  const t = useT();
  const { userId, accessToken, userRole, isViewOnly } = useAuthorized();
  const isOrgAdmin = useIsOrgAdmin();
  const { data: teams } = useTeams();
  const { logoUrl, logoUrlDark } = useTheme();
  const [erroredDarkLogo, setErroredDarkLogo] = useState<string | null>(null);
  const logout = useLogout(accessToken);

  const currentRoute = routeForPathname(usePathname());
  const selectedKey = findMenuItemKey(currentRoute);

  const [openGroups, setOpenGroups] = useState<Set<string>>(() => {
    const parent = findParentKey(currentRoute);
    return new Set(parent ? [parent] : []);
  });

  // Keep the active page's parent group expanded as the user navigates, using the
  // "adjust state during render" pattern rather than an effect (avoids a
  // setState-in-effect render cascade).
  const [prevRoute, setPrevRoute] = useState(currentRoute);
  if (currentRoute !== prevRoute) {
    setPrevRoute(currentRoute);
    const parent = findParentKey(currentRoute);
    if (parent && !openGroups.has(parent)) {
      setOpenGroups((prev) => new Set(prev).add(parent));
    }
  }

  // What the gateway says this session may do. The menu is built from that
  // answer rather than from the role label in the token, so a page is offered
  // exactly when the server would serve it.
  const { data: identity } = useSessionIdentity();
  const isPlatformAdmin = Boolean(identity?.capabilities?.includes(CAPABILITIES.platformAdmin));
  const isTeamAdmin = Boolean(identity?.teams?.some((team) => team.role === "team_admin"));
  const showOrganizations = isPlatformAdmin || isOrgAdmin;
  const showTeams = isPlatformAdmin || isOrgAdmin || isTeamAdmin;
  const showUsers = showTeams;
  const scopes = useQuotaNavigation(accessToken);
  // 身份与业务授权由两次请求返回，身份未就绪时不能把有团队目录的管理员误显示为仅额度池用户。
  const poolOnly = !!identity && !showTeams && scopes.some((o) => canOpenPools(o));

  /** 过滤每个导航项及子项。受保护分组默认拒绝，只有明确列出的可委派动作才可单项显示，防止顺带放开同组入口。 */
  const filterItems = (items: MenuItem[], protectedGroup = false): MenuItem[] =>
    items
      .map((item) => ({ ...item, children: item.children ? filterItems(item.children, protectedGroup) : undefined }))
      .filter((item) => {
        if (item.children && item.children.length === 0) return false;
        if (item.key === "quota-plans") return scopes.some(canOpenPlans);
        if (item.key === "platform-permissions") return scopes.some(canOpenPermissions);
        if (protectedGroup && !isPlatformAdmin) return false;
        if (item.key === "projects" && (!enableProjectsUI || !isPlatformAdmin)) return false;
        if (item.key === "organizations") return showOrganizations;
        if (item.key === "teams") return showTeams || poolOnly;
        if (item.key === "users") return showUsers;
        if (item.key === "guardrails-monitor") return isPlatformAdmin;
        return true;
      });

  const visibleGroups = menuGroups
    .map((group) => ({ groupLabel: group.groupLabel, items: filterItems(group.items, group.requiresPlatformAdmin) }))
    .filter((group) => group.items.length > 0);

  const toggleGroup = (key: string) => {
    if (collapsed) {
      onToggleCollapsed?.();
      setOpenGroups((prev) => new Set(prev).add(key));
      return;
    }
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderLeaf = (item: MenuItem, isChild: boolean) => {
    const active = selectedKey === item.key;
    const size = isChild ? "sub" : "default";
    const poolLink = item.key === "teams" && poolOnly;
    const resolvedItem = poolLink ? { ...item, label: "monthlyForms.studio.pools" } : item;
    const label = itemLabel(resolvedItem, t);

    if (item.external_url) {
      return (
        <a
          key={item.key}
          href={item.external_url}
          target="_blank"
          rel="noopener noreferrer"
          title={collapsed ? labelText(item, t) : undefined}
          data-active={active || undefined}
          className={cn(sidebarMenuButtonVariants({ isActive: active, size }))}
        >
          {item.icon}
          {label}
          <ExternalLink className="size-3.5 shrink-0 opacity-70 group-data-[collapsed=true]/sidebar:hidden" />
        </a>
      );
    }

    return (
      <Link
        key={item.key}
        href={poolLink ? quotaHref("pools") : uiHref(routeOf(item))}
        title={collapsed ? labelText(resolvedItem, t) : undefined}
        data-active={active || undefined}
        aria-current={active ? "page" : undefined}
        className={cn(sidebarMenuButtonVariants({ isActive: active, size }))}
      >
        {item.icon}
        {label}
      </Link>
    );
  };

  const renderItem = (item: MenuItem) => {
    const isGroup = !!item.children && item.children.length > 0;
    if (!isGroup) {
      return <SidebarMenuItem key={item.key}>{renderLeaf(item, false)}</SidebarMenuItem>;
    }

    const active = selectedKey === item.key;
    const open = openGroups.has(item.key);
    return (
      <SidebarMenuItem key={item.key}>
        <SidebarMenuButton
          isActive={active}
          aria-expanded={open}
          onClick={() => toggleGroup(item.key)}
          title={collapsed ? labelText(item, t) : undefined}
        >
          {item.icon}
          {itemLabel(item, t)}
          <ChevronRight
            className={cn(
              "size-4 shrink-0 transition-transform group-data-[collapsed=true]/sidebar:hidden",
              open && "rotate-90",
            )}
          />
        </SidebarMenuButton>
        {open && (
          <SidebarMenuSub>
            {item.children!.map((child) => (
              <SidebarMenuItem key={child.key}>{renderLeaf(child, true)}</SidebarMenuItem>
            ))}
          </SidebarMenuSub>
        )}
      </SidebarMenuItem>
    );
  };

  const reachableDarkLogo = logoUrlDark && logoUrlDark !== erroredDarkLogo ? logoUrlDark : null;
  const darkLogoSrc = reachableDarkLogo || logoUrl;

  return (
    <Sidebar collapsed={collapsed} className="border-sidebar-border">
      <SidebarHeader className="h-16 justify-center border-b border-sidebar-border bg-sidebar px-4 group-data-[collapsed=true]/sidebar:h-auto">
        <div className="flex items-center justify-between gap-2 group-data-[collapsed=true]/sidebar:flex-col">
          <div className="flex min-w-0 items-center gap-2">
            <Link href={uiHref("")} className="flex min-w-0 items-center" aria-label={t("site.homeAria")}>
              {logoUrl ? (
                <>
                  <img src={logoUrl} alt={t("site.logoAlt")} className={cn(LOGO_CLASS_NAME, "dark:hidden")} />
                  <img
                    src={darkLogoSrc || logoUrl}
                    alt=""
                    aria-hidden
                    onError={() => setErroredDarkLogo(logoUrlDark)}
                    className={cn(LOGO_CLASS_NAME, "hidden dark:block")}
                  />
                </>
              ) : (
                <>
                  <XHubMark className="size-7 shrink-0" />
                  <span className="ml-2.5 truncate text-lg font-semibold tracking-tight text-sidebar-foreground group-data-[collapsed=true]/sidebar:hidden">
                    {t("site.product")}
                  </span>
                </>
              )}
            </Link>
          </div>
          {onToggleCollapsed && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onToggleCollapsed}
              aria-label={collapsed ? t("header.expandSidebar") : t("header.collapseSidebar")}
              className="flex-none text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
            </Button>
          )}
        </div>
      </SidebarHeader>

      <nav className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 py-2 [scrollbar-color:var(--sidebar-border)_transparent]">
        {visibleGroups.map((group, gi) => (
          <SidebarGroup key={group.groupLabel}>
            {gi > 0 && <SidebarSeparator className="hidden group-data-[collapsed=true]/sidebar:block" />}
            <SidebarGroupLabel>{t(group.groupLabel)}</SidebarGroupLabel>
            <SidebarMenu>{group.items.map((item) => renderItem(item))}</SidebarMenu>
          </SidebarGroup>
        ))}
      </nav>

      <SidebarFooter>
        {/* Every signed-in person has usage of their own, and the card reads
            whatever the server scopes to them. */}
        {accessToken && (
          <SidebarUsageCard
            accessToken={accessToken}
            collapsed={collapsed}
            onExpandRail={() => onToggleCollapsed?.()}
          />
        )}
        <SidebarAccountMenu onLogout={logout} collapsed={collapsed} />
      </SidebarFooter>
    </Sidebar>
  );
};

export default Sidebar_;

export { menuGroups };
