type Reading = number | null;

export interface PolicyClose {
  kind: string; selected: boolean; titles: string; source_urls: string; evidence_stages: string;
  prior_t: Reading; index_return_pct: Reading; advance_pct: Reading; reason: string;
}
export interface ShadowTransition {
  kind: string; episode?: string; date?: string; reason?: string; suppressed_by?: string;
}
export interface TemperatureClose {
  kind: string; reason: string; selected: boolean; source_valid: boolean; episode_id?: string;
  warm: boolean; cool: boolean; low_run: Reading; high_run: Reading; low_watched: boolean; high_watched: boolean;
}
export interface ShadowEpisode {
  episode_id: string; source: string; origin: string; phase: string; confirmation_observed?: string | null;
}
export interface ShadowOrder {
  direction: string; planned_pp: Reading; reason: string; episode_id?: string;
}
export interface ShadowRecord {
  action: string; reason?: string; signal?: string; episode_id?: string; price?: Reading; notional_pp?: Reading;
  missing_price?: boolean; missing_limit_evidence?: boolean; limit_evidence?: string; sources?: string;
  cash_or_cap_gap_pp?: Reading;
}
export interface ShadowAccount {
  base_target_pct: Reading; hard_cap_pct: Reading; overlay_pct: Reading; risk_remaining_pp: Reading;
  risk_budget_pp: Reading; base_valid: boolean; base_allow_add: boolean; u_pct: number; confirmation: string;
  pending_orders: ShadowOrder[]; day_fills: ShadowRecord[]; day_records: ShadowRecord[]; active_episodes: ShadowEpisode[];
}
export type ShadowBookKey = 'wait_B_U5' | 'probe_B_U5';
export type ShadowBooks = Partial<Record<ShadowBookKey, ShadowAccount>>;
export interface ShadowObservation {
  day: string; market: { T: Reading };
  policy_at_close: PolicyClose[]; policy_transitions: ShadowTransition[]; temperature_at_close: TemperatureClose[];
  combined: ShadowBooks; comparison_510500?: ShadowBooks; '510500_current'?: boolean;
  policy_scan_status?: string; late_policy_ids?: string[]; transitions?: ShadowTransition[];
  interrupted_policy?: { anchor: string; strict_missing_closes: string[] }[];
  continuity?: { segment_start: string; unregistered_closes: string[]; old_exposure: string };
}
export type ShadowObservationResponse =
  | { ok: true; source: 'empty'; message?: string }
  | { ok: true; source: 'missing'; day: string }
  | { ok: true; source: 'weekend_plan'; day: string; locked_at: string; observation: ShadowObservation }
  | { ok: true; source: 'capture'; day: string; recorded_at: string;
      track?: 'prospective' | 'reconstructed' | 'unverified'; observation: ShadowObservation };
