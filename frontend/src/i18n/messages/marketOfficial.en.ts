export const official = {
  expiredHelpTitle: "Automatic pricing is paused until the reference is updated",
  expiredRecovery:
    "This version bundles official references with XHub and has no separate reference import or online update. Ask your maintainer for an XHub version containing newly reviewed price cards, upgrade, refresh this comparison and recheck the reference. Rechecking or refreshing Modelink cannot renew an expired source snapshot.",
  expiredManual:
    "Until a reviewed update is available, keep the current prices or explicitly review and confirm supplier prices manually. Manual updates do not certify official pricing.",

  recordedReview: "Recorded manual review",
  recordedSource: "Recorded review source",
  checkResult: "Reference check completed: {status}",

  clear: "Resolve manual conflict",
  clearTitle: "Resolve manual conflict for {name}",
  clearHelp:
    "Record your resolution reason. This only removes the manual lock and returns to unverified. Recheck the official reference before automatic pricing can resume; no prices change here.",
  clearReason: "Resolution reason",
  clearConfirm: "Confirm resolution",
  clearFailed:
    "Resolution was not saved. Another reviewer may have changed this evidence. Your reason is retained; refresh and review the latest reference before retrying.",
  awaitingRecheck:
    "Manual conflict resolved; official reference is still unverified. Recheck before automatic pricing resumes.",

  status: {
    verified: "Matches the reviewed snapshot",
    conflict: "Price differences detected",
    expired: "Reference snapshot expired",
    unknown: "Insufficient evidence",
  },
  candidateStatus: "Modelink vs official reference: {status}",
  currentStatus: "Deployed prices vs official reference: {status}",
  stickyConflict:
    "A recorded conflict pauses automatic pricing. Review the source before explicitly checking again; manual review locks require a manual resolution.",
  boundary:
    "Compares standard first-party global text prices. Regional, batch, priority, tool and multimodal charges are not certified by this check.",
  details: "Official reference and itemized differences",
  model: "Exact upstream model: {model}",
  checked: "Source reviewed: {date}",
  expires: "Review valid until: {date}",
  expiryBoundary:
    "The 7-day review validity is not the provider’s price effective interval. Rechecking cannot renew an expired source snapshot.",
  unknown: "Unknown",
  source: "Official source {index}",
  missing: "Missing dimensions: {dimensions}",
  table: {
    current: "Deployed prices vs reference · USD / 1M tokens",
    candidate: "Modelink prices vs reference · USD / 1M tokens",
  },
  columns: {
    dimension: "Billing dimension",
    range: "Total input range",
    quoted: "Quoted price",
    reference: "Reference price",
    difference: "Difference",
  },
  check: "Recheck official reference",
  failed: "Reference check failed. Refresh the comparison and retry; existing prices were retained.",
  manualWarning:
    "These Modelink prices are not confirmed to match a current official reference. Confirming still adopts the displayed supplier prices and does not clear a recorded reference conflict; review the differences and your agreement first.",
  reasons: {
    official_reference_unverified: "The source review is missing or invalid.",
    official_reference_expired: "The source snapshot review expired.",
    historical_model_reference: "A historical model snapshot cannot authorize current automatic pricing.",
    reference_not_effective: "The official price effective interval does not cover this time.",
    official_time_policy_unverified: "Time-of-day or holiday pricing is not fully verified.",
    official_rule_scope_unknown: "The official rule scope is incomplete.",
    official_range_incomplete: "Input ranges overlap or do not cover the official model capacity.",
    official_output_range_unverified: "Output conditions do not cover the official model capacity.",
    official_rate_dimension_unknown: "The price has an unsupported unit, time window or cache meaning.",
    official_dimensions_missing: "Some official billing dimensions are missing.",
    official_rate_difference: "At least one rate differs from the reviewed source.",
    official_model_identity_unknown: "No official reference is registered for this exact upstream model.",
    candidate_price_unavailable: "The candidate market price is not available for automatic pricing.",
  },
};
