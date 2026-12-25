import type { Db } from '../db/types.js';
import { effectiveMonthlyBudget } from '../lib/budget.js';
import {
  matchesAllFilterRules,
  parseFilterRules,
  type FilterRule,
  type ModelFilterCandidate,
} from '../lib/chain-filters.js';

export interface ModelScoreSnapshot {
  reliability: number;   // 0..1
  speed: number;         // 0..1
  intelligence: number;  // 0..1
  score: number;         // 0..1
}

export interface ProfileRulesDraft {
  includeKeywords?: string | null;
  excludeKeywords?: string | null;
  filterRules?: FilterRule[] | string | null;
}

export interface RuleDiffItem {
  modelDbId: number;
  modelId: string;
  displayName: string;
  platform: string;
}

export interface ManualConflictItem extends RuleDiffItem {
  currentEnabled: boolean;
  ruleWantsEnabled: boolean;
}

export interface ProfileRulesPreview {
  matchCount: number;
  matchedIds: number[];
  hasRules: boolean;
  toAdd: RuleDiffItem[];
  toDisable: RuleDiffItem[];
  manualConflicts: ManualConflictItem[];
  manualKeptCount: number;
}

export interface ApplyProfileRulesOptions {
  scores?: ReadonlyMap<number, ModelScoreSnapshot>;
  resolution?: Record<string, 'keep' | 'apply'>;
  defaultConflictAction?: 'keep' | 'apply';
}

export function getActiveProfileId(db: Db): number | null {
  const setting = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string } | undefined;
  if (!setting) return null;
  const profileId = parseInt(setting.value, 10);
  if (!Number.isInteger(profileId)) return null;
  const profile = db.prepare('SELECT id FROM profiles WHERE id = ?').get(profileId) as { id: number } | undefined;
  return profile ? profileId : null;
}

// Keyword rules (#1868). Words are plain, case-insensitive substrings of the
// model id: no regex, so a rule cannot fail to parse or match everything by
// accident.
export const MAX_KEYWORDS = 20;
export const MAX_KEYWORD_LENGTH = 40;

export function parseKeywords(value: string | null | undefined): string[] {
  const words = (value ?? '')
    .split(',')
    .map(word => word.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(words)];
}

/** The stored form: normalized words joined by ", ", or NULL for no rule. */
export function normalizeKeywords(value: string | null | undefined): string | null {
  const words = parseKeywords(value);
  return words.length > 0 ? words.join(', ') : null;
}

export function matchesKeywords(modelId: string, include: string[], exclude: string[]): boolean {
  const id = modelId.toLowerCase();
  return include.some(word => id.includes(word)) && !exclude.some(word => id.includes(word));
}

interface BackfillProfile {
  id: number;
  include: string[];
  exclude: string[];
  filterRules: FilterRule[];
}

interface ModelRowForFilter {
  id: number;
  model_id: string;
  display_name: string;
  platform: string;
  context_window: number | null;
  size_label: string;
  intelligence_rank: number;
  speed_rank: number;
  monthly_token_budget: string;
  tpd_limit: number | null;
  supports_vision: number;
  supports_tools: number;
}

function toFilterCandidate(
  row: ModelRowForFilter,
  scores?: ReadonlyMap<number, ModelScoreSnapshot>,
): ModelFilterCandidate {
  const s = scores?.get(row.id);
  return {
    modelDbId: row.id,
    modelId: row.model_id,
    displayName: row.display_name,
    platform: row.platform,
    contextWindow: row.context_window,
    sizeLabel: row.size_label,
    intelligenceRank: row.intelligence_rank,
    speedRank: row.speed_rank,
    monthlyBudget: effectiveMonthlyBudget(row),
    supportsVision: row.supports_vision === 1,
    supportsTools: row.supports_tools === 1,
    reliability: (s?.reliability ?? 0) * 100,
    speedScore: (s?.speed ?? 0) * 100,
    intelligenceScore: (s?.intelligence ?? 0) * 100,
    overallScore: (s?.score ?? 0) * 100,
  };
}

// Chains the backfill writes to: those that still follow the whole catalog
// (#895), those with a keyword rule (#1868), and those with filter_rules. A
// chain created with `empty: true` and no rules holds exactly what was put in
// it, and a catalog sync must not quietly refill it.
function backfillProfiles(db: Db): BackfillProfile[] {
  const rows = db.prepare(`
    SELECT id, auto_include_new_models, include_keywords, exclude_keywords, filter_rules
      FROM profiles
     WHERE auto_include_new_models = 1
        OR (include_keywords IS NOT NULL AND TRIM(include_keywords) != '')
        OR (filter_rules IS NOT NULL AND TRIM(filter_rules) != '')
     ORDER BY id ASC
  `).all() as {
    id: number;
    auto_include_new_models: number;
    include_keywords: string | null;
    exclude_keywords: string | null;
    filter_rules: string | null;
  }[];
  return rows
    .map(row => ({
      id: row.id,
      include: parseKeywords(row.include_keywords),
      exclude: parseKeywords(row.exclude_keywords),
      filterRules: parseFilterRules(row.filter_rules),
      all: row.auto_include_new_models === 1,
    }))
    .filter(row => row.include.length > 0 || row.filterRules.length > 0 || row.all)
    .map(({ id, include, exclude, filterRules }) => ({ id, include, exclude, filterRules }));
}

function accepts(profile: BackfillProfile, candidate: ModelFilterCandidate): boolean {
  if (profile.include.length > 0 && !matchesKeywords(candidate.modelId, profile.include, profile.exclude)) {
    return false;
  }
  if (profile.filterRules.length > 0 && !matchesAllFilterRules(candidate, profile.filterRules)) {
    return false;
  }
  return true;
}

export function ensureModelInProfiles(db: Db, modelDbId: number, scores?: ReadonlyMap<number, ModelScoreSnapshot>): void {
  const profiles = backfillProfiles(db);
  const fallback = db.prepare(`
    SELECT f.enabled, f.disabled_by_retirement,
           m.id, m.model_id, m.display_name, m.platform, m.context_window,
           m.size_label, m.intelligence_rank, m.speed_rank, m.monthly_token_budget,
           m.tpd_limit, m.supports_vision, m.supports_tools
      FROM fallback_config f JOIN models m ON m.id = f.model_db_id
     WHERE f.model_db_id = ?
  `).get(modelDbId) as (ModelRowForFilter & { enabled: number; disabled_by_retirement: number }) | undefined;
  if (!fallback) return;

  const candidate = toFilterCandidate(fallback, scores);
  const exists = db.prepare('SELECT 1 FROM profile_models WHERE profile_id = ? AND model_db_id = ?');
  const maxPriority = db.prepare('SELECT COALESCE(MAX(priority), 0) AS max_priority FROM profile_models WHERE profile_id = ?');
  const insert = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement) VALUES (?, ?, ?, ?, ?)');

  for (const profile of profiles) {
    if (!accepts(profile, candidate)) continue;
    // A row that exists is the user's (or an earlier sync's) decision: a
    // model switched off by hand or marked manual_override stays untouched.
    if (exists.get(profile.id, modelDbId)) continue;
    const max = maxPriority.get(profile.id) as { max_priority: number };
    insert.run(profile.id, modelDbId, max.max_priority + 1, fallback.enabled, fallback.disabled_by_retirement);
  }
}

export function ensureAllModelsInProfiles(db: Db, scores?: ReadonlyMap<number, ModelScoreSnapshot>): void {
  const profiles = backfillProfiles(db);
  if (profiles.length === 0) return;

  const missing = db.prepare(`
    SELECT m.id, m.model_id, m.display_name, m.platform, m.context_window,
           m.size_label, m.intelligence_rank, m.speed_rank, m.monthly_token_budget,
           m.tpd_limit, m.supports_vision, m.supports_tools,
           f.enabled, f.disabled_by_retirement
      FROM fallback_config f
      JOIN models m ON m.id = f.model_db_id
      LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
     WHERE pm.id IS NULL
     ORDER BY f.priority, m.id
  `);
  const maxPriority = db.prepare('SELECT COALESCE(MAX(priority), 0) AS max_priority FROM profile_models WHERE profile_id = ?');
  const insert = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement) VALUES (?, ?, ?, ?, ?)');

  // One transaction for the whole backfill (#1047): under WAL each bare
  // insert.run() is its own commit + fsync, and profiles × missing models of
  // those, run on the event loop, is how a catalog sync froze every request
  // on the box for minutes on slow storage.
  db.transaction(() => {
    for (const profile of profiles) {
      const rows = (missing.all(profile.id) as (ModelRowForFilter & { enabled: number; disabled_by_retirement: number })[])
        .filter(row => accepts(profile, toFilterCandidate(row, scores)));
      if (rows.length === 0) continue;
      const max = maxPriority.get(profile.id) as { max_priority: number };
      rows.forEach((row, index) => {
        insert.run(profile.id, row.id, max.max_priority + index + 1, row.enabled, row.disabled_by_retirement);
      });
    }
  })();
}

function loadProfileRules(
  db: Db,
  profileId: number,
  draft?: ProfileRulesDraft,
): { include: string[]; exclude: string[]; filterRules: FilterRule[]; hasRules: boolean } | null {
  const saved = db.prepare('SELECT include_keywords, exclude_keywords, filter_rules FROM profiles WHERE id = ?')
    .get(profileId) as { include_keywords: string | null; exclude_keywords: string | null; filter_rules: string | null } | undefined;
  if (!saved) return null;

  const includeRaw = draft?.includeKeywords !== undefined ? draft.includeKeywords : saved.include_keywords;
  const excludeRaw = draft?.excludeKeywords !== undefined ? draft.excludeKeywords : saved.exclude_keywords;
  const filterRaw = draft?.filterRules !== undefined ? draft.filterRules : saved.filter_rules;

  const include = parseKeywords(includeRaw);
  const exclude = parseKeywords(excludeRaw);
  const filterRules = parseFilterRules(filterRaw);
  return {
    include,
    exclude,
    filterRules,
    hasRules: include.length > 0 || filterRules.length > 0,
  };
}

function loadCatalogForRules(db: Db, profileId: number) {
  return db.prepare(`
    SELECT m.id, m.model_id, m.display_name, m.platform, m.context_window,
           m.size_label, m.intelligence_rank, m.speed_rank, m.monthly_token_budget,
           m.tpd_limit, m.supports_vision, m.supports_tools,
           f.priority, f.disabled_by_retirement AS retired,
           pm.enabled AS chain_enabled,
           COALESCE(pm.manual_override, 0) AS manual_override
      FROM fallback_config f
      JOIN models m ON m.id = f.model_db_id
      LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
     WHERE m.enabled = 1
     ORDER BY f.priority, m.id
  `).all(profileId) as (ModelRowForFilter & {
    priority: number;
    retired: number;
    chain_enabled: number | null;
    manual_override: number;
  })[];
}

/**
 * Compute what draft (or saved) rules would add/disable on a chain and list
 * every manually-overridden row that conflicts with the rule result.
 */
export function previewProfileRules(
  db: Db,
  profileId: number,
  draft?: ProfileRulesDraft,
  scores?: ReadonlyMap<number, ModelScoreSnapshot>,
): ProfileRulesPreview {
  const rules = loadProfileRules(db, profileId, draft);
  if (!rules || !rules.hasRules) {
    return {
      matchCount: 0,
      matchedIds: [],
      hasRules: false,
      toAdd: [],
      toDisable: [],
      manualConflicts: [],
      manualKeptCount: 0,
    };
  }

  const profile: BackfillProfile = { id: profileId, ...rules };
  const rows = loadCatalogForRules(db, profileId);
  const matchedIds: number[] = [];
  const toAdd: RuleDiffItem[] = [];
  const toDisable: RuleDiffItem[] = [];
  const manualConflicts: ManualConflictItem[] = [];
  let matchCount = 0;
  let manualKeptCount = 0;

  for (const row of rows) {
    if (row.retired === 1) continue;
    const candidate = toFilterCandidate(row, scores);
    const matches = accepts(profile, candidate);
    if (matches) {
      matchCount++;
      matchedIds.push(row.id);
    }

    const currentEnabled = row.chain_enabled === 1;
    const item: RuleDiffItem = {
      modelDbId: row.id,
      modelId: row.model_id,
      displayName: row.display_name,
      platform: row.platform,
    };

    if (row.manual_override === 1) {
      if (currentEnabled !== matches) {
        manualConflicts.push({ ...item, currentEnabled, ruleWantsEnabled: matches });
      } else {
        manualKeptCount++;
      }
      continue;
    }

    if (matches && !currentEnabled) {
      toAdd.push(item);
    } else if (!matches && currentEnabled) {
      toDisable.push(item);
    }
  }

  return {
    matchCount,
    matchedIds,
    hasRules: true,
    toAdd,
    toDisable,
    manualConflicts,
    manualKeptCount,
  };
}

/**
 * Apply a chain's saved keyword + filter rules to the catalog now. If all
 * rules were cleared, existing models stay untouched (chain becomes manual).
 * Rows with `manual_override = 1` are kept unless resolved as `'apply'`.
 */
export function applyProfileRules(
  db: Db,
  profileId: number,
  opts?: ApplyProfileRulesOptions,
): number {
  const rules = loadProfileRules(db, profileId);
  if (!rules || !rules.hasRules) return 0;

  const profile: BackfillProfile = { id: profileId, ...rules };
  const rows = loadCatalogForRules(db, profileId);
  const defaultAction = opts?.defaultConflictAction ?? 'keep';
  const resolution = opts?.resolution;

  const maxPriority = db.prepare('SELECT COALESCE(MAX(priority), 0) AS max_priority FROM profile_models WHERE profile_id = ?');
  const insert = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement, manual_override) VALUES (?, ?, ?, 1, 0, 0)');
  const updateState = db.prepare('UPDATE profile_models SET enabled = ?, manual_override = 0 WHERE profile_id = ? AND model_db_id = ?');

  let changed = 0;
  db.transaction(() => {
    let next = (maxPriority.get(profileId) as { max_priority: number }).max_priority + 1;
    for (const row of rows) {
      if (row.retired === 1) continue;
      const matches = accepts(profile, toFilterCandidate(row, opts?.scores));
      const currentEnabled = row.chain_enabled === 1;

      if (row.manual_override === 1) {
        if (currentEnabled === matches) continue;
        const decision = resolution?.[String(row.id)] ?? defaultAction;
        if (decision === 'apply') {
          updateState.run(matches ? 1 : 0, profileId, row.id);
          changed++;
        }
        continue;
      }

      if (matches) {
        if (row.chain_enabled === null) {
          insert.run(profileId, row.id, next++);
          changed++;
        } else if (row.chain_enabled === 0) {
          updateState.run(1, profileId, row.id);
          changed++;
        }
      } else if (row.chain_enabled === 1) {
        updateState.run(0, profileId, row.id);
        changed++;
      }
    }
  })();
  return changed;
}

/** Backwards-compatible alias for callers invoking applyKeywordRule. */
export function applyKeywordRule(db: Db, profileId: number): number {
  return applyProfileRules(db, profileId);
}
