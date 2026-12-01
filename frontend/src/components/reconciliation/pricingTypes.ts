/** 独立价格API的只读形状；金额始终为十进制字符串，页面不得用浮点重算或将unknown补零。 */
export interface PricingReference {
  status: string;
  source_urls: string[];
  checked_at: string;
  hash: string;
  historical: boolean;
  effective_from?: string;
  effective_to?: string;
}
/** 完整型号与官方参考快照绑定；缺少的维度不等于免费，执行上下文必须另外验证。 */
export interface PricingProfile {
  id: string;
  provider: string;
  model_version: string;
  currency: string;
  unit: string;
  rates: Record<string, string>;
  reference: PricingReference;
  required_context: string[];
  unsupported_dimensions: string[];
  threshold_exclusive?: number;
  long_multiplier?: string;
  long_output_multiplier?: string;
  time_policy?: string;
  max_context_tokens?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
}
/** 部署覆盖只盘点精确上游身份，不认证部署当前费率；供应商以非秘密连接名显示。 */
export interface PricingCoverage {
  id: string;
  name: string;
  upstream_model: string;
  pricing_model: string;
  pricing_source: string;
  supplier: string;
  disabled: boolean;
  status: string;
  profile_id?: string;
  supported_dimensions: string[];
  missing_dimensions: string[];
  required_context: string[];
  reasons: string[];
}
/** 声明契约对应固定受检源码版本；当前选择不能证明历史记录使用相同版本。 */
export interface PricingCapability {
  id: string;
  platform: string;
  revision: string;
  required_fields: string[];
  limitations: string[];
}
/** 用量互斥桶；reasoning为输出子集，null表示供应商未给出，不能再收一次费用。 */
export type PricingUsage = Record<string, number | null>;
/** 单次官方快照试算；unknown时没有金额，reference_only包含明确适用边界。 */
export interface PricingEstimate {
  status: string;
  profile_id?: string;
  reference?: PricingReference;
  reference_usd?: string;
  components: { dimension: string; quantity: number; usd_per_million: string; amount_usd: string }[];
  reasons: string[];
}
/** 已保存的逐笔价格分析；快照数量是实收计费量，三项差额由服务端精确计算。 */
export interface PricingAnalysisData {
  version: string;
  normalization: { status: string; contract: string; usage?: PricingUsage; reasons: string[]; evidence_hash: string };
  estimate: PricingEstimate;
  observed_usd?: string;
  base_usd?: string;
  difference_usd?: string;
  differences: { kind: string; amount_usd: string }[];
  xhub_snapshot?: {
    status: string;
    reasons: string[];
    billed_usage?: PricingUsage;
    estimate: PricingEstimate;
    recomputed_usd?: string;
    xhub_amount_usd?: string;
    arithmetic_difference_usd?: string;
    rate_differences: { dimension: string; billed_rate: string; reference_rate?: string; difference?: string }[];
    usage_differences: { dimension: string; supplier: number; xhub_billed: number; difference: number }[];
    difference_components: { kind: string; amount_usd: string }[];
  };
}
