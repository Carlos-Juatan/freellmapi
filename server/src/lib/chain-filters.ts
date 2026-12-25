// Composable auto-filter rules for named fallback chains (`profiles`).

export type FilterRuleField =
  | 'contextWindow'
  | 'sizeTier'
  | 'intelligenceRank'
  | 'speedRank'
  | 'reliability'
  | 'speedScore'
  | 'intelligenceScore'
  | 'overallScore'
  | 'monthlyBudget'
  | 'supportsVision'
  | 'supportsTools';

export type FilterRuleOp = 'between' | 'gte' | 'lte' | 'eq';

export interface FilterRule {
  field: FilterRuleField;
  op: FilterRuleOp;
  value?: number | boolean | null;
  min?: number | null;
  max?: number | null;
}

export interface ModelFilterCandidate {
  modelDbId: number;
  modelId: string;
  displayName: string;
  platform: string;
  contextWindow: number | null;
  sizeLabel: string;
  intelligenceRank: number;
  speedRank: number;
  monthlyBudget: number;
  supportsVision: boolean;
  supportsTools: boolean;
  reliability: number;        // 0..100
  speedScore: number;         // 0..100
  intelligenceScore: number;  // 0..100
  overallScore: number;       // 0..100
}

export const FILTER_RULE_FIELDS: readonly FilterRuleField[] = [
  'contextWindow',
  'sizeTier',
  'intelligenceRank',
  'speedRank',
  'reliability',
  'speedScore',
  'intelligenceScore',
  'overallScore',
  'monthlyBudget',
  'supportsVision',
  'supportsTools',
] as const;

export const BOOLEAN_FILTER_FIELDS: readonly FilterRuleField[] = [
  'supportsVision',
  'supportsTools',
] as const;

export const PERCENT_FILTER_FIELDS: readonly FilterRuleField[] = [
  'reliability',
  'speedScore',
  'intelligenceScore',
  'overallScore',
] as const;

export const SIZE_TIER_VALUE: Record<string, number> = {
  Small: 1,
  Medium: 2,
  Large: 3,
  Frontier: 4,
};

export const SIZE_TIER_LABELS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1, label: 'Small' },
  { value: 2, label: 'Medium' },
  { value: 3, label: 'Large' },
  { value: 4, label: 'Frontier' },
];

export const MAX_FILTER_RULES = 20;

export function isBooleanFilterField(field: FilterRuleField): boolean {
  return field === 'supportsVision' || field === 'supportsTools';
}

export function isPercentFilterField(field: FilterRuleField): boolean {
  return (
    field === 'reliability'
    || field === 'speedScore'
    || field === 'intelligenceScore'
    || field === 'overallScore'
  );
}

function resolveCandidateValue(
  candidate: ModelFilterCandidate,
  field: FilterRuleField,
): number | boolean | null {
  switch (field) {
    case 'contextWindow':
      return candidate.contextWindow;
    case 'sizeTier':
      return Object.hasOwn(SIZE_TIER_VALUE, candidate.sizeLabel)
        ? SIZE_TIER_VALUE[candidate.sizeLabel]
        : null;
    case 'intelligenceRank':
      return candidate.intelligenceRank;
    case 'speedRank':
      return candidate.speedRank;
    case 'reliability':
      return candidate.reliability;
    case 'speedScore':
      return candidate.speedScore;
    case 'intelligenceScore':
      return candidate.intelligenceScore;
    case 'overallScore':
      return candidate.overallScore;
    case 'monthlyBudget':
      return candidate.monthlyBudget;
    case 'supportsVision':
      return candidate.supportsVision;
    case 'supportsTools':
      return candidate.supportsTools;
  }
}

export function matchesFilterRule(
  candidate: ModelFilterCandidate,
  rule: FilterRule,
): boolean {
  const actual = resolveCandidateValue(candidate, rule.field);
  // Missing/unknown field values are excluded only when that field is constrained.
  if (actual === null || actual === undefined) return false;

  if (isBooleanFilterField(rule.field)) {
    if (rule.op !== 'eq' || typeof rule.value !== 'boolean') return false;
    return actual === rule.value;
  }

  if (typeof actual !== 'number' || !Number.isFinite(actual)) return false;

  if (rule.op === 'between') {
    const hasMin = typeof rule.min === 'number' && Number.isFinite(rule.min);
    const hasMax = typeof rule.max === 'number' && Number.isFinite(rule.max);
    if (!hasMin && !hasMax) return true;
    if (hasMin && actual < (rule.min as number)) return false;
    if (hasMax && actual > (rule.max as number)) return false;
    return true;
  }

  if (typeof rule.value !== 'number' || !Number.isFinite(rule.value)) return false;
  if (rule.op === 'gte') return actual >= rule.value;
  if (rule.op === 'lte') return actual <= rule.value;
  return actual === rule.value;
}

export function matchesAllFilterRules(
  candidate: ModelFilterCandidate,
  rules: readonly FilterRule[],
): boolean {
  if (rules.length === 0) return true;
  return rules.every(rule => matchesFilterRule(candidate, rule));
}

function isValidRule(item: unknown): item is FilterRule {
  if (!item || typeof item !== 'object') return false;
  const r = item as Record<string, unknown>;
  if (typeof r.field !== 'string' || !(FILTER_RULE_FIELDS as readonly string[]).includes(r.field)) {
    return false;
  }
  if (r.op !== 'between' && r.op !== 'gte' && r.op !== 'lte' && r.op !== 'eq') {
    return false;
  }
  return true;
}

/** Parse stored JSON (or array) safely; never throws on corrupted rows. */
export function parseFilterRules(raw: string | FilterRule[] | null | undefined): FilterRule[] {
  if (!raw) return [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isValidRule);
}

/** Serialized DB form: JSON array string, or NULL when no rules are configured. */
export function serializeFilterRules(rules: FilterRule[] | null | undefined): string | null {
  if (!rules || rules.length === 0) return null;
  return JSON.stringify(rules);
}
