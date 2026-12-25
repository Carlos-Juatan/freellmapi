import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, Layers, ListFilter, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { apiFetch, type ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Tooltip } from '@/components/tooltip'
import { parseKeywords } from '@/lib/chain-keywords'
import {
  FILTER_RULE_FIELDS,
  SIZE_TIER_LABELS,
  isBooleanFilterField,
  parseFilterRules,
  type FilterRule,
  type FilterRuleField,
  type FilterRuleOp,
} from '@/lib/chain-filters'

// Named fallback chains (#960/#895). The backend /api/profiles CRUD is
// complete and every chain is listed as an `auto:<name>` model in /v1/models;
// this panel is the missing dashboard surface: list chains, create new ones,
// switch the active chain (the fallback table below then edits that chain),
// and delete custom ones.
//
// Deliberately a secondary, collapsed-by-default accordion on the Fallback
// page rather than its own nav entry: most installs use one chain forever, and
// the routing table below is what the page is for.

const COLLAPSED_KEY = 'freellmapi.chainManager.collapsed'

function readCollapsed(): boolean {
  try {
    const stored = localStorage.getItem(COLLAPSED_KEY)
    return stored === null ? true : stored === '1'
  } catch {
    return true
  }
}

export interface Chain {
  id: number
  name: string
  emoji: string
  color: string
  type: 'default' | 'builtin' | 'custom'
  is_favorite: number
  sort_order: number
  auto_sort: string | null
  // Per-chain routing preset (NULL = inherit the global routing_strategy).
  routing_strategy?: string | null
  layout_config: string | null
  // 0 once the chain opts out of the catalog-sync backfill (#895), which is
  // what an empty-created chain does — it stays exactly as hand-built.
  auto_include_new_models: number
  // Keyword rules (#1868): comma-separated words. A catalog model whose id
  // contains an include word (and no exclude word) joins this chain on sync.
  include_keywords?: string | null
  exclude_keywords?: string | null
  // Composable range/capability filter rules (JSON array in DB).
  filter_rules?: string | null
  created_at: string
}

interface RuleDiffItem {
  modelDbId: number
  modelId: string
  displayName: string
  platform: string
}

interface ManualConflictItem extends RuleDiffItem {
  currentEnabled: boolean
  ruleWantsEnabled: boolean
}

interface RulesPreview {
  matchCount: number
  matchedIds: number[]
  hasRules: boolean
  toAdd: RuleDiffItem[]
  toDisable: RuleDiffItem[]
  manualConflicts: ManualConflictItem[]
  manualKeptCount: number
}

export const PREVIEW_FILTER_QUERY_KEY = ['chains', 'previewFilter'] as const

export interface ChainPreviewFilter {
  chainId: number
  chainName: string
  modelDbIds: number[]
}

function defaultRule(): FilterRule {
  return { field: 'contextWindow', op: 'gte', value: 64000 }
}

function defaultValueForField(field: FilterRuleField): Pick<FilterRule, 'op' | 'value' | 'min' | 'max'> {
  if (isBooleanFilterField(field)) return { op: 'eq', value: true }
  if (field === 'sizeTier') return { op: 'gte', value: 2 }
  if (field === 'contextWindow') return { op: 'gte', value: 64000 }
  if (field === 'monthlyBudget') return { op: 'gte', value: 1000000 }
  if (field === 'reliability' || field === 'speedScore' || field === 'intelligenceScore' || field === 'overallScore') {
    return { op: 'gte', value: 70 }
  }
  return { op: 'lte', value: 100 }
}

export function ChainManager() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [newName, setNewName] = useState('')
  const [startEmpty, setStartEmpty] = useState(true)
  const [createError, setCreateError] = useState('')
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed)
  // Inline rename (#1179): one row is editable at a time, like the Playground
  // conversation list. Renaming is safe mid-flight — routing resolves the name
  // at request time — but in-flight auto:<old-name> requests fail, so the
  // confirm step says so.
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameError, setRenameError] = useState('')
  // Rules editor: one chain at a time, like rename.
  const [rulesId, setRulesId] = useState<number | null>(null)
  const [includeDraft, setIncludeDraft] = useState('')
  const [excludeDraft, setExcludeDraft] = useState('')
  const [filterDraft, setFilterDraft] = useState<FilterRule[]>([])
  const [previewResult, setPreviewResult] = useState<RulesPreview | null>(null)
  const [conflictResolution, setConflictResolution] = useState<Record<string, 'keep' | 'apply'>>({})
  const [rulesError, setRulesError] = useState('')

  const { data: chains = [] } = useQuery<Chain[]>({
    queryKey: ['profiles'],
    queryFn: () => apiFetch('/api/profiles'),
  })
  const { data: active } = useQuery<{ activeProfileId: number | null }>({
    queryKey: ['profiles', 'active'],
    queryFn: () => apiFetch('/api/profiles/active'),
  })

  const clearPreview = () => {
    setPreviewResult(null)
    setConflictResolution({})
    queryClient.setQueryData<ChainPreviewFilter | null>(PREVIEW_FILTER_QUERY_KEY, null)
  }

  const updateFilterRule = (index: number, patch: Partial<FilterRule>) => {
    setFilterDraft(prev => prev.map((r, i) => (i === index ? { ...r, ...patch } : r)))
    clearPreview()
  }

  const changeRuleField = (index: number, field: FilterRuleField) => {
    const defaults = defaultValueForField(field)
    setFilterDraft(prev => prev.map((r, i) => (i === index ? { field, ...defaults } : r)))
    clearPreview()
  }

  const changeRuleOp = (index: number, op: FilterRuleOp) => {
    setFilterDraft(prev => prev.map((r, i) => {
      if (i !== index) return r
      if (op === 'between') {
        const base = typeof r.value === 'number' ? r.value : (r.field === 'sizeTier' ? 2 : 0)
        return { field: r.field, op, min: r.min ?? base, max: r.max ?? (r.field === 'sizeTier' ? 4 : base) }
      }
      const base = typeof r.value === 'number' ? r.value : (typeof r.min === 'number' ? r.min : 0)
      return { field: r.field, op, value: base }
    }))
    clearPreview()
  }

  const removeFilterRule = (index: number) => {
    setFilterDraft(prev => prev.filter((_, i) => i !== index))
    clearPreview()
  }

  const invalidate = async () => {
    // Resolve WHICH chain is active before refreshing anything keyed on it
    // (#1047): invalidating ['fallback'] first refetched the chain table under
    // the old profile id — a wasted full-catalog round trip, and the write that
    // poisoned the old chain's cache entry with the new chain's rows.
    await queryClient.refetchQueries({ queryKey: ['profiles', 'active'], exact: true })
    queryClient.invalidateQueries({ queryKey: ['profiles'] })
    // The fallback table renders the active chain; refresh it too. The prefix
    // covers the chain, routing, token-usage and rate-limit queries.
    queryClient.invalidateQueries({ queryKey: ['fallback'] })
  }

  // Per-chain routing preset. PUT is a partial update, so sending only
  // routing_strategy leaves the rest of the chain alone; null clears it back to
  // "inherit the global strategy".
  const setStrategy = useMutation({
    mutationFn: ({ profileId, strategy }: { profileId: number; strategy: string | null }) =>
      apiFetch(`/api/profiles/${profileId}`, {
        method: 'PUT',
        body: JSON.stringify({ routing_strategy: strategy }),
      }),
    onSuccess: () => invalidate(),
  })

  const createChain = useMutation({
    mutationFn: (payload: { name: string; empty: boolean }) =>
      apiFetch('/api/profiles', { method: 'POST', body: JSON.stringify(payload) }),
    onSuccess: () => {
      invalidate()
      setNewName('')
      setCreateError('')
    },
    // Names are validated server-side (max 20 chars, Latin/digits/-/_ only, a
    // list of reserved words, no duplicates). Say which rule was broken rather
    // than swallowing the 400/409.
    onError: (error: ApiError) => setCreateError(error.message || t('chains.createFailed')),
  })
  const setActive = useMutation({
    mutationFn: (profileId: number) =>
      apiFetch('/api/profiles/active', { method: 'POST', body: JSON.stringify({ profileId }) }),
    onSuccess: invalidate,
  })
  const deleteChain = useMutation({
    mutationFn: (profileId: number) =>
      apiFetch(`/api/profiles/${profileId}`, { method: 'DELETE' }),
    onSuccess: invalidate,
  })
  const previewRules = useMutation({
    mutationFn: ({ profileId, include, exclude, filterRules }: { profileId: number; chainName: string; include: string; exclude: string; filterRules: FilterRule[] }) =>
      apiFetch<RulesPreview>(`/api/profiles/${profileId}/rules/preview`, {
        method: 'POST',
        body: JSON.stringify({
          include_keywords: include || null,
          exclude_keywords: exclude || null,
          filter_rules: filterRules.length > 0 ? filterRules : null,
        }),
      }),
    onSuccess: (data, vars) => {
      setPreviewResult(data)
      queryClient.setQueryData<ChainPreviewFilter | null>(
        PREVIEW_FILTER_QUERY_KEY,
        data.hasRules ? { chainId: vars.profileId, chainName: vars.chainName, modelDbIds: data.matchedIds } : null,
      )
      const initial: Record<string, 'keep' | 'apply'> = {}
      for (const c of data.manualConflicts) initial[String(c.modelDbId)] = 'keep'
      setConflictResolution(initial)
      setRulesError('')
    },
    onError: (error: ApiError) => setRulesError(error.message || t('chains.rulesFailed')),
  })
  const saveRules = useMutation({
    mutationFn: ({
      profileId,
      include,
      exclude,
      filterRules,
      resolution,
    }: {
      profileId: number
      include: string
      exclude: string
      filterRules: FilterRule[]
      resolution: Record<string, 'keep' | 'apply'>
    }) =>
      apiFetch(`/api/profiles/${profileId}`, {
        method: 'PUT',
        body: JSON.stringify({
          include_keywords: include || null,
          exclude_keywords: exclude || null,
          filter_rules: filterRules.length > 0 ? filterRules : null,
          reapply_rules: true,
          conflict_resolution: resolution,
          default_conflict_action: 'keep',
        }),
      }),
    onSuccess: () => {
      invalidate()
      setRulesId(null)
      clearPreview()
      setRulesError('')
    },
    onError: (error: ApiError) => setRulesError(error.message || t('chains.rulesFailed')),
  })
  const renameChain = useMutation({
    mutationFn: ({ profileId, name }: { profileId: number; name: string }) =>
      apiFetch(`/api/profiles/${profileId}`, { method: 'PUT', body: JSON.stringify({ name }) }),
    onSuccess: () => {
      invalidate()
      setRenamingId(null)
      setRenameError('')
    },
    // Same server rules as create (charset, length, reserved, taken); show
    // which one fired instead of leaving the row stuck in edit mode.
    onError: (error: ApiError) => setRenameError(error.message || t('chains.renameFailed')),
  })

  if (chains.length === 0) return null

  const activeId = active?.activeProfileId ?? null

  function toggle() {
    setCollapsed(prev => {
      const next = !prev
      try { localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  return (
    <section className="rounded-lg border bg-card">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-label={collapsed ? t('common.show') : t('common.hide')}
        className={`flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left ${collapsed ? '' : 'border-b'}`}
      >
        <div className="flex items-center gap-2">
          <Layers className="size-4 text-muted-foreground" />
          <div>
            <h2 className="text-sm font-medium">{t('chains.title')}</h2>
            <p className="text-xs text-muted-foreground">{t('chains.description')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
            {t('chains.count', { count: chains.length })}
          </span>
          <ChevronDown className={`size-4 text-muted-foreground transition-transform ${collapsed ? '-rotate-90' : ''}`} />
        </div>
      </button>

      {!collapsed && (
        <div className="p-4">
          <div className="space-y-2">
            {chains.map(chain => {
              const isActive = chain.id === activeId
              const isProtected = chain.type === 'default' || chain.type === 'builtin'
              const isRenaming = renamingId === chain.id
              if (isRenaming) {
                return (
                  <form
                    key={chain.id}
                    className="flex items-center gap-2 rounded-xl border border-foreground/25 bg-muted/50 px-3 py-2"
                    onSubmit={e => {
                      e.preventDefault()
                      const name = renameDraft.trim()
                      if (!name || renameChain.isPending) return
                      if (name !== chain.name
                        && !window.confirm(t('chains.renameConfirm', { oldName: chain.name, name }))) return
                      renameChain.mutate({ profileId: chain.id, name })
                    }}
                  >
                    <Input
                      autoFocus
                      value={renameDraft}
                      onChange={e => {
                        setRenameDraft(e.target.value)
                        setRenameError('')
                      }}
                      onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); setRenamingId(null); setRenameError('') } }}
                      aria-label={t('chains.renamePlaceholder')}
                      placeholder={t('chains.renamePlaceholder')}
                      className="h-7 max-w-48 text-sm"
                    />
                    <Button type="submit" size="sm" variant="secondary" className="h-7 px-2 text-xs" disabled={!renameDraft.trim() || renameChain.isPending}>
                      {t('common.save')}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => { setRenamingId(null); setRenameError('') }}>
                      {t('common.cancel')}
                    </Button>
                    {renameError && <span className="text-xs text-rose-600 dark:text-rose-400">{renameError}</span>}
                  </form>
                )
              }
              return (
                <div key={chain.id}>
                <div
                  className={`flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 ${
                    isActive ? 'border-foreground/25 bg-muted/50' : 'border-transparent hover:bg-muted/40'
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-sm font-medium" title={chain.name}>
                    {chain.emoji || <Layers className="size-3.5 text-muted-foreground" />}
                    <span className="truncate">{chain.name}</span>
                  </span>
                  {/* The id a client sends to pick this chain per request. */}
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    auto:{chain.name.toLowerCase()}
                  </code>
                  {isActive && (
                    <Badge variant="secondary" className="gap-1">
                      <Check className="size-3" />
                      {t('chains.active')}
                    </Badge>
                  )}
                  {isProtected && !isActive && (
                    <span className="text-[11px] text-muted-foreground">{t('chains.default')}</span>
                  )}
                  {chain.auto_include_new_models === 0 && (
                    <Tooltip text={t('chains.curatedHint')}>
                      <span className="cursor-help text-[11px] text-muted-foreground underline decoration-dotted underline-offset-2">
                        {t('chains.curated')}
                      </span>
                    </Tooltip>
                  )}
                  {parseKeywords(chain.include_keywords).length > 0 && (
                    <Tooltip text={t('chains.rulesSavedHint')}>
                      <span className="cursor-help rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                        {t('chains.rulesSaved', { words: parseKeywords(chain.include_keywords).join(', ') })}
                      </span>
                    </Tooltip>
                  )}
                  {parseFilterRules(chain.filter_rules).length > 0 && (
                    <Tooltip text={t('chains.filterCountHint')}>
                      <span className="cursor-help rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
                        {t('chains.filterCount', { count: parseFilterRules(chain.filter_rules).length })}
                      </span>
                    </Tooltip>
                  )}
                  {/* Rank this chain's own models by its own preset. Rendered
                      for every chain because a NULL value is itself meaningful
                      ("inherit"), and the operator needs to see which it is. */}
                  <select
                    value={chain.routing_strategy ?? ''}
                    onChange={e => setStrategy.mutate({
                      profileId: chain.id,
                      strategy: e.target.value || null,
                    })}
                    disabled={setStrategy.isPending}
                    title={t('chains.strategyHint')}
                    aria-label={t('chains.strategy')}
                    className="h-6 cursor-pointer rounded-md border border-input bg-background px-1 text-[11px] text-muted-foreground disabled:opacity-50"
                  >
                    <option value="">{t('chains.strategyInherit')}</option>
                    <option value="priority">{t('chains.strategyPriority')}</option>
                    <option value="balanced">{t('chains.strategyBalanced')}</option>
                    <option value="smartest">{t('chains.strategySmartest')}</option>
                    <option value="fastest">{t('chains.strategyFastest')}</option>
                    <option value="reliable">{t('chains.strategyReliable')}</option>
                  </select>
                  <span className="flex-1" />
                  {/* Actions wrap as one group, so a narrow row never strands
                      a single icon on its own line. */}
                  <span className="flex items-center">
                  {!isActive && (
                    <Tooltip text={t('chains.activateHint')}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        disabled={setActive.isPending}
                        onClick={() => setActive.mutate(chain.id)}
                      >
                        {t('chains.activate')}
                      </Button>
                    </Tooltip>
                  )}
                  {!isProtected && (
                    <Tooltip text={t('chains.rulesHint')}>
                      <Button
                        variant={rulesId === chain.id ? 'secondary' : 'outline'}
                        size="sm"
                        className="mr-1 h-7 gap-1 px-2 text-xs"
                        aria-label={t('chains.rules')}
                        aria-expanded={rulesId === chain.id}
                        onClick={() => {
                          if (rulesId === chain.id) { setRulesId(null); clearPreview(); return }
                          setRulesId(chain.id)
                          setRulesError('')
                          setIncludeDraft(chain.include_keywords ?? '')
                          setExcludeDraft(chain.exclude_keywords ?? '')
                          setFilterDraft(parseFilterRules(chain.filter_rules))
                          clearPreview()
                        }}
                      >
                        <ListFilter className="size-3.5" />
                        <span>{t('chains.rulesButton')}</span>
                      </Button>
                    </Tooltip>
                  )}
                  {!isProtected && (
                    <Tooltip text={t('chains.renameHint')}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        aria-label={t('chains.renameHint')}
                        disabled={renameChain.isPending}
                        onClick={() => {
                          setRenamingId(chain.id)
                          setRenameDraft(chain.name)
                          setRenameError('')
                        }}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                    </Tooltip>
                  )}
                  {!isProtected && (
                    <Tooltip text={t('chains.deleteHint')}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-rose-600"
                        aria-label={t('chains.deleteHint')}
                        disabled={deleteChain.isPending}
                        onClick={() => {
                          if (window.confirm(t('chains.deleteConfirm', { name: chain.name }))) {
                            deleteChain.mutate(chain.id)
                          }
                        }}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </Tooltip>
                  )}
                  </span>
                </div>
                {rulesId === chain.id && (
                  <form
                    className="mt-1 space-y-3 rounded-xl bg-muted/50 px-3 py-3"
                    onSubmit={e => {
                      e.preventDefault()
                      if (saveRules.isPending) return
                      saveRules.mutate({
                        profileId: chain.id,
                        include: parseKeywords(includeDraft).join(', '),
                        exclude: parseKeywords(excludeDraft).join(', '),
                        filterRules: filterDraft,
                        resolution: conflictResolution,
                      })
                    }}
                  >
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="space-y-1 text-xs text-muted-foreground">
                        <span>{t('chains.rulesInclude')}</span>
                        <Input
                          value={includeDraft}
                          onChange={e => { setIncludeDraft(e.target.value); clearPreview() }}
                          placeholder={t('chains.rulesIncludePlaceholder')}
                          className="h-8 text-sm text-foreground"
                        />
                      </label>
                      <label className="space-y-1 text-xs text-muted-foreground">
                        <span>{t('chains.rulesExclude')}</span>
                        <Input
                          value={excludeDraft}
                          onChange={e => { setExcludeDraft(e.target.value); clearPreview() }}
                          placeholder={t('chains.rulesExcludePlaceholder')}
                          className="h-8 text-sm text-foreground"
                        />
                      </label>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-muted-foreground">{t('chains.filterRulesTitle')}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-6 gap-1 px-2 text-[11px]"
                          onClick={() => { setFilterDraft(prev => [...prev, defaultRule()]); clearPreview() }}
                        >
                          <Plus className="size-3" />
                          {t('chains.filterAddRule')}
                        </Button>
                      </div>

                      {filterDraft.length === 0 ? (
                        <p className="text-[11px] text-muted-foreground">{t('chains.filterEmpty')}</p>
                      ) : (
                        <div className="space-y-1.5">
                          {filterDraft.map((rule, idx) => {
                            const isBool = isBooleanFilterField(rule.field)
                            const isTier = rule.field === 'sizeTier'
                            return (
                              <div key={idx} className="flex flex-wrap items-center gap-1.5 rounded-lg bg-background/80 p-1.5">
                                <select
                                  value={rule.field}
                                  onChange={e => changeRuleField(idx, e.target.value as FilterRuleField)}
                                  aria-label={t('chains.filterField')}
                                  className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                                >
                                  {FILTER_RULE_FIELDS.map(f => (
                                    <option key={f} value={f}>{t(`chains.field.${f}`)}</option>
                                  ))}
                                </select>

                                {!isBool && (
                                  <select
                                    value={rule.op}
                                    onChange={e => changeRuleOp(idx, e.target.value as FilterRuleOp)}
                                    aria-label={t('chains.filterOperator')}
                                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                                  >
                                    <option value="gte">{t('chains.op.gte')}</option>
                                    <option value="lte">{t('chains.op.lte')}</option>
                                    <option value="between">{t('chains.op.between')}</option>
                                    <option value="eq">{t('chains.op.eq')}</option>
                                  </select>
                                )}

                                {isBool ? (
                                  <select
                                    value={rule.value === false ? 'false' : 'true'}
                                    onChange={e => updateFilterRule(idx, { op: 'eq', value: e.target.value === 'true' })}
                                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                                  >
                                    <option value="true">{t('chains.boolYes')}</option>
                                    <option value="false">{t('chains.boolNo')}</option>
                                  </select>
                                ) : rule.op === 'between' ? (
                                  <>
                                    {isTier ? (
                                      <>
                                        <select
                                          value={rule.min ?? 1}
                                          onChange={e => updateFilterRule(idx, { min: Number(e.target.value) })}
                                          className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                                        >
                                          {SIZE_TIER_LABELS.map(tier => (
                                            <option key={tier.value} value={tier.value}>{tier.label}</option>
                                          ))}
                                        </select>
                                        <span className="text-[11px] text-muted-foreground">{t('chains.op.and')}</span>
                                        <select
                                          value={rule.max ?? 4}
                                          onChange={e => updateFilterRule(idx, { max: Number(e.target.value) })}
                                          className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                                        >
                                          {SIZE_TIER_LABELS.map(tier => (
                                            <option key={tier.value} value={tier.value}>{tier.label}</option>
                                          ))}
                                        </select>
                                      </>
                                    ) : (
                                      <>
                                        <Input
                                          type="number"
                                          value={rule.min ?? ''}
                                          onChange={e => updateFilterRule(idx, { min: e.target.value === '' ? null : Number(e.target.value) })}
                                          placeholder={t('chains.filterMin')}
                                          className="h-7 w-28 text-xs tabular-nums"
                                        />
                                        <span className="text-[11px] text-muted-foreground">{t('chains.op.and')}</span>
                                        <Input
                                          type="number"
                                          value={rule.max ?? ''}
                                          onChange={e => updateFilterRule(idx, { max: e.target.value === '' ? null : Number(e.target.value) })}
                                          placeholder={t('chains.filterMax')}
                                          className="h-7 w-28 text-xs tabular-nums"
                                        />
                                      </>
                                    )}
                                  </>
                                ) : isTier ? (
                                  <select
                                    value={typeof rule.value === 'number' ? rule.value : 2}
                                    onChange={e => updateFilterRule(idx, { value: Number(e.target.value) })}
                                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                                  >
                                    {SIZE_TIER_LABELS.map(tier => (
                                      <option key={tier.value} value={tier.value}>{tier.label}</option>
                                    ))}
                                  </select>
                                ) : (
                                  <Input
                                    type="number"
                                    value={typeof rule.value === 'number' ? rule.value : ''}
                                    onChange={e => updateFilterRule(idx, { value: e.target.value === '' ? null : Number(e.target.value) })}
                                    placeholder={t('chains.filterValue')}
                                    className="h-7 w-28 text-xs tabular-nums"
                                  />
                                )}

                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="ml-auto h-7 px-1.5 text-muted-foreground hover:text-rose-600"
                                  aria-label={t('chains.filterRemoveRule')}
                                  onClick={() => removeFilterRule(idx)}
                                >
                                  <X className="size-3.5" />
                                </Button>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>

                    {previewResult && (
                      <div className="space-y-2 rounded-lg border bg-background/70 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium tabular-nums">
                            {t('chains.rulesMatches', { count: previewResult.matchCount })}
                          </span>
                          <span className="text-emerald-600 dark:text-emerald-400 tabular-nums">
                            +{previewResult.toAdd.length} {t('chains.previewAdd')}
                          </span>
                          <span className="text-rose-600 dark:text-rose-400 tabular-nums">
                            -{previewResult.toDisable.length} {t('chains.previewDisable')}
                          </span>
                          {previewResult.manualConflicts.length > 0 && (
                            <span className="text-amber-600 dark:text-amber-400 tabular-nums">
                              {t('chains.previewConflicts', { count: previewResult.manualConflicts.length })}
                            </span>
                          )}
                        </div>

                        {previewResult.manualConflicts.length > 0 && (
                          <div className="space-y-1.5 border-t pt-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[11px] font-medium text-muted-foreground">
                                {t('chains.conflictTitle')}
                              </span>
                              <div className="flex gap-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 px-1.5 text-[11px]"
                                  onClick={() => {
                                    const next: Record<string, 'keep' | 'apply'> = {}
                                    for (const c of previewResult.manualConflicts) next[String(c.modelDbId)] = 'keep'
                                    setConflictResolution(next)
                                  }}
                                >
                                  {t('chains.conflictKeepAll')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 px-1.5 text-[11px]"
                                  onClick={() => {
                                    const next: Record<string, 'keep' | 'apply'> = {}
                                    for (const c of previewResult.manualConflicts) next[String(c.modelDbId)] = 'apply'
                                    setConflictResolution(next)
                                  }}
                                >
                                  {t('chains.conflictApplyAll')}
                                </Button>
                              </div>
                            </div>
                            <div className="max-h-40 space-y-1 overflow-y-auto">
                              {previewResult.manualConflicts.map(conflict => {
                                const choice = conflictResolution[String(conflict.modelDbId)] ?? 'keep'
                                return (
                                  <div
                                    key={conflict.modelDbId}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded bg-muted/60 px-2 py-1"
                                  >
                                    <div className="min-w-0 flex-1">
                                      <code className="truncate font-mono text-[11px]">{conflict.modelId}</code>
                                      <span className="ml-1.5 text-[10px] text-muted-foreground">
                                        {conflict.platform} · {conflict.currentEnabled ? t('chains.stateOn') : t('chains.stateOff')} ({t('chains.stateManual')}) → {conflict.ruleWantsEnabled ? t('chains.stateOn') : t('chains.stateOff')} ({t('chains.stateRule')})
                                      </span>
                                    </div>
                                    <div className="flex gap-1">
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant={choice === 'keep' ? 'secondary' : 'ghost'}
                                        className="h-6 px-2 text-[10px]"
                                        onClick={() => setConflictResolution(prev => ({ ...prev, [String(conflict.modelDbId)]: 'keep' }))}
                                      >
                                        {t('chains.conflictKeep')}
                                      </Button>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant={choice === 'apply' ? 'secondary' : 'ghost'}
                                        className="h-6 px-2 text-[10px]"
                                        onClick={() => setConflictResolution(prev => ({ ...prev, [String(conflict.modelDbId)]: 'apply' }))}
                                      >
                                        {t('chains.conflictApply')}
                                      </Button>
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    <p className="text-[11px] text-muted-foreground">{t('chains.rulesNoteAnd')}</p>
                    {rulesError && <p className="text-xs text-rose-600 dark:text-rose-400">{rulesError}</p>}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 px-2 text-xs"
                        disabled={previewRules.isPending}
                        onClick={() => previewRules.mutate({
                          profileId: chain.id,
                          chainName: chain.name,
                          include: parseKeywords(includeDraft).join(', '),
                          exclude: parseKeywords(excludeDraft).join(', '),
                          filterRules: filterDraft,
                        })}
                      >
                        <RefreshCw className={`size-3 ${previewRules.isPending ? 'animate-spin' : ''}`} />
                        {t('chains.previewRefilter')}
                      </Button>
                      <Button type="submit" size="sm" variant="secondary" className="h-7 px-2 text-xs" disabled={saveRules.isPending}>
                        {t('chains.saveAndApply')}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => { setRulesId(null); clearPreview() }}>
                        {t('common.cancel')}
                      </Button>
                    </div>
                  </form>
                )}
                </div>
              )
            })}
          </div>

          <form
            className="mt-3 flex gap-2"
            onSubmit={e => {
              e.preventDefault()
              const name = newName.trim()
              if (name && !createChain.isPending) createChain.mutate({ name, empty: startEmpty })
            }}
          >
            <Input
              value={newName}
              onChange={e => {
                setNewName(e.target.value)
                setCreateError('')
              }}
              placeholder={t('chains.createPlaceholder')}
              aria-label={t('chains.createPlaceholder')}
              className="h-8"
            />
            <Button type="submit" size="sm" className="h-8" disabled={!newName.trim() || createChain.isPending}>
              <Plus className="size-3.5" />
              {t('chains.create')}
            </Button>
          </form>
          <label className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={startEmpty}
              onChange={e => setStartEmpty(e.target.checked)}
              className="size-3.5 accent-foreground"
            />
            <span>{t('chains.startEmpty')}</span>
            <Tooltip text={t('chains.startEmptyHint')}>
              <span className="cursor-help underline decoration-dotted underline-offset-2">?</span>
            </Tooltip>
          </label>

          {createError
            ? <p className="mt-1.5 text-xs text-rose-600 dark:text-rose-400">{createError}</p>
            : <p className="mt-1.5 text-xs text-muted-foreground">{t('chains.nameRules')}</p>}
        </div>
      )}
    </section>
  )
}
