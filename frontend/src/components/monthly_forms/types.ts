export type MonthlyAction =
  | "form.read"
  | "form.write"
  | "form.publish"
  | "entry.read"
  | "entry.supplement"
  | "entry.export"
  | "usage.export"
  | "quota.request"
  | "quota.review"
  | "quota.configure"
  | "quota.delegate"
  | "quota.reassign";

export interface MonthlyOrganization {
  id: string;
  name: string;
  permissions: MonthlyAction[];
  grants?: { action: MonthlyAction; team_ids: string[] }[];
  teams: { id: string; name: string }[];
  members?: { id: string; name: string; email: string; team_id?: string }[];
  can_manage_roles: boolean;
}

export interface MonthlyOption {
  id: string;
  label: string;
  amount_usd: number | null;
}

export interface MonthlyForm {
  id: string;
  organization_id: string;
  title: string;
  description: string;
  month: string;
  timezone: string;
  opens_at: string;
  closes_at: string;
  period_start: string;
  period_end: string;
  options: MonthlyOption[];
  default_option_id: string;
  team_ids: string[];
  user_ids?: string[];
  status: "draft" | "published";
  revision: number;
  state?: "draft" | "upcoming" | "open" | "closed";
  participant_count?: number;
  audience_limited?: boolean;
  permissions?: MonthlyAction[];
}

export interface MonthlyEntry {
  form_id: string;
  user_id: string;
  name: string;
  email: string;
  team_id: string;
  team_name: string;
  option_id: string;
  effective_option_id: string;
  source: "unfilled" | "self" | "supplement";
  revision: number;
  updated_at: string | null;
  reason?: string;
  can_submit?: boolean;
  can_supplement?: boolean;
}

export interface MonthlyRole {
  id: string;
  organization_id: string;
  name: string;
  grants: { action: MonthlyAction; team_ids: string[] }[];
  user_ids: string[];
  revision: number;
}

export interface MonthlyDetail {
  form: MonthlyForm;
  my_entry: MonthlyEntry | null;
  permissions: MonthlyAction[];
}
export const monthlyActions: MonthlyAction[] = [
  "form.read",
  "form.write",
  "form.publish",
  "entry.read",
  "entry.supplement",
  "entry.export",
  "usage.export",
  "quota.request",
  "quota.review",
  "quota.configure",
  "quota.delegate",
  "quota.reassign",
];
