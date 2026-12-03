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
  supplier_names?: string[];
  timezone: string;
  has_credential: boolean;
  has_refresh_token?: boolean;
  authorization_status?: string;
  usage_contract?: string;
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
  /** 上游公开接口自报的版本及固定相对路径；不代表已核验计费规则，旧接口可省略。 */
  upstream_version?: string;
  upstream_version_source?: string;
}
/** 一次授权范围内的 XHub 账单证据；缺 attempt_id 表示历史日志，不能推断为零出站。 */
export interface LocalRecord {
  request_id: string;
  supplier: string;
  model: string;
  amount: string;
  timestamp: string;
  upstream_id: string;
  attempt_id?: string;
  attempt_ordinal?: number;
  attempt_state?: "dispatch_started" | "response_observed" | "transport_failed";
  attempt_finalized?: boolean;
  status_code?: number;
  protocol?: string;
  usage_reported?: boolean;
  usage?: Record<string, unknown>;
  raw_usage?: Record<string, unknown>;
  price_source?: unknown;
  price_snapshot?: unknown;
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
  xhub_record?: LocalRecord;
}
/** 持久化对账批次；完整采集和逐笔相同是不同条件。 */
export interface Run {
  id: string;
  source_id: string;
  source?: Source;
  created_at: string;
  from: string;
  to: string;
  status: string;
  collection_complete: boolean;
  record_count: number;
  matched_count: number;
  totals: {
    xhub_usd: string;
    supplier_usd: string;
    difference_usd: string;
    unknown_amounts: number;
    noncomparable_currency_records?: number;
  };
  findings?: Finding[];
  limitations?: string[];
}

/** 人工处理记录冻结理由、操作人和时间；分类只改变复核视图，不修改账单金额或原始比较。 */
export interface ResolutionEvent {
  id: string;
  run_id: string;
  finding_id: string;
  revision: number;
  action: "accept_difference" | "waiting_supplier" | "reopen" | "confirm_failure" | "confirm_direct_call";
  state: "open" | "accepted" | "waiting_supplier";
  previous_state: string;
  reason: string;
  category?: string;
  cause?: string;
  actor: { id: string; kind: string; name: string };
  created_at: string;
}

/** 批次处理摘要独立于不可变账单；缺少条目表示未人工处理，读取失败不能解释为没有异常。 */
export interface ReviewSummary {
  run_id: string;
  resolutions: Record<string, ResolutionEvent>;
  scope_reasons: Record<string, string[]>;
}
