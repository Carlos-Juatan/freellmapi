// Composable auto-filter rules for named chains.
// Mirrors server/src/lib/chain-filters.ts (like client/src/lib/chain-keywords.ts)
// because shared/ is types-only and not compiled into JS at runtime.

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
  | 'supportsTools'

export type FilterRuleOp = 'between' | 'gte' | 'lte' | 'eq'

export interface FilterRule {
  field: FilterRuleField
  op: FilterRuleOp
  value?: number | boolean | null
  min?: number | null
  max?: number | null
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
] as const

export const SIZE_TIER_LABELS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1, label: 'Small' },
  { value: 2, label: 'Medium' },
  { value: 3, label: 'Large' },
  { value: 4, label: 'Frontier' },
]

export function isBooleanFilterField(field: FilterRuleField): boolean {
  return field === 'supportsVision' || field === 'supportsTools'
}

function isValidRule(item: unknown): item is FilterRule {
  if (!item || typeof item !== 'object') return false
  const r = item as Record<string, unknown>
  if (typeof r.field !== 'string' || !(FILTER_RULE_FIELDS as readonly string[]).includes(r.field)) {
    return false
  }
  return r.op === 'between' || r.op === 'gte' || r.op === 'lte' || r.op === 'eq'
}

export function parseFilterRules(raw: string | FilterRule[] | null | undefined): FilterRule[] {
  if (!raw) return []
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return []
    }
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter(isValidRule)
}
