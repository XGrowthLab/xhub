import type { PricingAnalysisData } from "./pricingTypes";
/** 账单来源公开字段；凭据仅在保存请求携带，读接口只返回是否已配置。 */
export interface Source {
  id: string;
  name: string;
  platform: "newapi" | "sub2api";
  base_url: string;
  account_id: string;
  upstream_key_ids: string[];
  supplier_ids: string[];
  timezone: string;
  has_credential: boolean;
  created_at?: string;
  updated_at?: string;
}
/** 来源验证结果；限制信息必须显示，不能用日志可读代替全面计费认证。 */
export interface Capability {
  platform: string;
  level: string;
  can_sync: boolean;
  can_import: boolean;
  verified_at: string;
  limitations: string[];
  sample_count: number;
}
/** 一条关联结果保留双方事实及独立状态，金额使用十进制字符串。 */
export interface Finding {
  id: string;
  status: string;
  request_id: string;
  xhub_request_id?: string;
  model: string;
  supplier_amount?: string;
  xhub_amount?: string;
  difference?: string;
  reasons: string[];
  pricing_analysis?: PricingAnalysisData;
  supplier_record?: unknown;
  xhub_record?: unknown;
}
/** 持久化对账批次；完整采集和逐笔相同是不同条件。 */
export interface Run {
  id: string;
  source_id: string;
  created_at: string;
  from: string;
  to: string;
  status: string;
  collection_complete: boolean;
  record_count: number;
  matched_count: number;
  totals: { xhub_usd: string; supplier_usd: string; difference_usd: string; unknown_amounts: number };
  findings?: Finding[];
  limitations?: string[];
}
