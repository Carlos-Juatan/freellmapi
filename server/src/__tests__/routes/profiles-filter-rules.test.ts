import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  ensureAllModelsInProfiles,
  ensureModelInProfiles,
} from '../../services/profile-models.js';
import { resolveRoutingChain } from '../../services/router.js';
import {
  matchesAllFilterRules,
  matchesFilterRule,
  parseFilterRules,
  type ModelFilterCandidate,
} from '../../lib/chain-filters.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

let seq = 0;
function addCatalogModel(opts: {
  modelId: string;
  platform?: string;
  contextWindow?: number | null;
  sizeLabel?: string;
  intelligenceRank?: number;
  speedRank?: number;
  supportsVision?: number;
  supportsTools?: number;
}): number {
  const db = getDb();
  const inserted = db.prepare(`
    INSERT INTO models (
      platform, model_id, display_name, intelligence_rank, speed_rank,
      size_label, context_window, supports_vision, supports_tools, enabled
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    opts.platform ?? 'groq',
    opts.modelId,
    `Test ${opts.modelId}`,
    opts.intelligenceRank ?? 500,
    opts.speedRank ?? 500,
    opts.sizeLabel ?? 'Medium',
    opts.contextWindow === undefined ? 64000 : opts.contextWindow,
    opts.supportsVision ?? 0,
    opts.supportsTools ?? 0,
  );
  const id = Number(inserted.lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, 900 + seq++);
  return id;
}

function chainRows(profileId: number) {
  return getDb().prepare(`
    SELECT m.id, m.model_id, pm.enabled, COALESCE(pm.manual_override, 0) AS manual_override
    FROM profile_models pm
    JOIN models m ON m.id = pm.model_db_id
    WHERE pm.profile_id = ?
    ORDER BY pm.priority ASC
  `).all(profileId) as { id: number; model_id: string; enabled: number; manual_override: number }[];
}

function enabledIds(profileId: number): string[] {
  return chainRows(profileId).filter(r => r.enabled === 1).map(r => r.model_id);
}

async function createEmpty(name: string): Promise<number> {
  const { status, body } = await request('POST', '/api/profiles', { name, empty: true });
  expect(status).toBe(201);
  return body.id;
}

describe('shared chain-filters helpers', () => {
  const sample: ModelFilterCandidate = {
    modelDbId: 1,
    modelId: 'test-model',
    displayName: 'Test',
    platform: 'groq',
    contextWindow: 128000,
    sizeLabel: 'Large',
    intelligenceRank: 50,
    speedRank: 20,
    monthlyBudget: 1_000_000,
    supportsVision: true,
    supportsTools: false,
    reliability: 85,
    speedScore: 70,
    intelligenceScore: 80,
    overallScore: 78,
  };

  it('evaluates gte, lte, between, eq and boolean rules', () => {
    expect(matchesFilterRule(sample, { field: 'contextWindow', op: 'gte', value: 64000 })).toBe(true);
    expect(matchesFilterRule(sample, { field: 'contextWindow', op: 'lte', value: 64000 })).toBe(false);
    expect(matchesFilterRule(sample, { field: 'contextWindow', op: 'between', min: 64000, max: 128000 })).toBe(true);
    expect(matchesFilterRule(sample, { field: 'sizeTier', op: 'eq', value: 3 })).toBe(true);
    expect(matchesFilterRule(sample, { field: 'supportsVision', op: 'eq', value: true })).toBe(true);
    expect(matchesFilterRule(sample, { field: 'supportsTools', op: 'eq', value: true })).toBe(false);
    expect(matchesAllFilterRules(sample, [
      { field: 'contextWindow', op: 'gte', value: 64000 },
      { field: 'reliability', op: 'gte', value: 80 },
    ])).toBe(true);
    expect(matchesAllFilterRules(sample, [
      { field: 'contextWindow', op: 'gte', value: 64000 },
      { field: 'reliability', op: 'gte', value: 90 },
    ])).toBe(false);
  });

  it('excludes null contextWindow only when constrained and safely parses bad JSON', () => {
    const nullCtx: ModelFilterCandidate = { ...sample, contextWindow: null };
    expect(matchesFilterRule(nullCtx, { field: 'contextWindow', op: 'gte', value: 0 })).toBe(false);
    expect(matchesFilterRule(nullCtx, { field: 'reliability', op: 'gte', value: 80 })).toBe(true);
    expect(parseFilterRules('not-json')).toEqual([]);
    expect(parseFilterRules(null)).toEqual([]);
  });
});

describe('profile filter_rules API and manual override workflow', () => {
  beforeEach(async () => {
    initDb(':memory:');
    app = createApp();
    dashToken = await mintDashboardToken();
    seq = 0;
  });

  it('validates filter rule bounds and blocks protected chains', async () => {
    const id = await createEmpty('validated');
    const badRange = await request('PUT', `/api/profiles/${id}`, {
      filter_rules: [{ field: 'contextWindow', op: 'between', min: 128000, max: 64000 }],
    });
    expect(badRange.status).toBe(400);

    const badTier = await request('PUT', `/api/profiles/${id}`, {
      filter_rules: [{ field: 'sizeTier', op: 'eq', value: 5 }],
    });
    expect(badTier.status).toBe(400);

    const badBool = await request('PUT', `/api/profiles/${id}`, {
      filter_rules: [{ field: 'supportsVision', op: 'gte', value: 1 }],
    });
    expect(badBool.status).toBe(400);

    const defaultProf = getDb().prepare("SELECT id FROM profiles WHERE type = 'default'").get() as { id: number };
    const blocked = await request('PUT', `/api/profiles/${defaultProf.id}`, {
      filter_rules: [{ field: 'contextWindow', op: 'gte', value: 64000 }],
    });
    expect(blocked.status).toBe(403);
  });

  it('applies composable AND rules and evaluates multi-provider rows independently', async () => {
    addCatalogModel({ modelId: 'small-32k', contextWindow: 32000, sizeLabel: 'Small', supportsTools: 1 });
    addCatalogModel({ modelId: 'shared-model', platform: 'groq', contextWindow: 128000, sizeLabel: 'Large', supportsTools: 1 });
    addCatalogModel({ modelId: 'shared-model', platform: 'cerebras', contextWindow: 32000, sizeLabel: 'Large', supportsTools: 1 });
    addCatalogModel({ modelId: 'large-no-tools', contextWindow: 200000, sizeLabel: 'Frontier', supportsTools: 0 });
    addCatalogModel({ modelId: 'null-ctx', contextWindow: null, sizeLabel: 'Large', supportsTools: 1 });

    const id = await createEmpty('high-ctx');
    const res = await request('PUT', `/api/profiles/${id}`, {
      filter_rules: [
        { field: 'contextWindow', op: 'between', min: 64000, max: 256000 },
        { field: 'sizeTier', op: 'gte', value: 3 },
        { field: 'supportsTools', op: 'eq', value: true },
      ],
    });
    expect(res.status).toBe(200);
    const rows = getDb().prepare(`
      SELECT m.platform, m.model_id
      FROM profile_models pm JOIN models m ON m.id = pm.model_db_id
      WHERE pm.profile_id = ? AND pm.enabled = 1
    `).all(id) as { platform: string; model_id: string }[];
    expect(rows).toEqual([{ platform: 'groq', model_id: 'shared-model' }]);

    const resolved = resolveRoutingChain('auto:high-ctx');
    expect(resolved.chain.filter(c => c.enabled).map(c => c.model_id)).toEqual(['shared-model']);
  });

  it('tracks manual toggles, surfaces conflicts on preview, and resolves keep vs apply', async () => {
    const modelA = addCatalogModel({ modelId: 'match-a', contextWindow: 128000, sizeLabel: 'Large' });
    const modelB = addCatalogModel({ modelId: 'match-b', contextWindow: 128000, sizeLabel: 'Large' });
    const modelC = addCatalogModel({ modelId: 'no-match-c', contextWindow: 16000, sizeLabel: 'Small' });

    const id = await createEmpty('custom-group');
    await request('PUT', `/api/profiles/${id}`, {
      filter_rules: [{ field: 'contextWindow', op: 'gte', value: 64000 }],
    });
    expect(enabledIds(id)).toEqual(['match-a', 'match-b']);

    // Activate group and manually toggle modelA OFF, modelB stays ON, modelC ON.
    await request('POST', '/api/profiles/active', { profileId: id });
    const fallbackUpdate = await request('PUT', '/api/fallback', [
      { modelDbId: modelA, priority: 1, enabled: false },
      { modelDbId: modelB, priority: 2, enabled: true },
      { modelDbId: modelC, priority: 3, enabled: true },
    ]);
    expect(fallbackUpdate.status).toBe(200);

    const rowsAfterManual = chainRows(id);
    expect(rowsAfterManual.find(r => r.id === modelA)?.manual_override).toBe(1);
    expect(rowsAfterManual.find(r => r.id === modelB)?.manual_override).toBe(0);
    expect(rowsAfterManual.find(r => r.id === modelC)?.manual_override).toBe(1);

    // Preview re-filter: modelA and modelC conflict with the rule.
    const preview = await request('POST', `/api/profiles/${id}/rules/preview`, {});
    expect(preview.status).toBe(200);
    expect(preview.body.manualConflicts.map((c: any) => c.modelId).sort()).toEqual(['match-a', 'no-match-c']);

    // Keep modelA manual (stays OFF + flagged), apply rule on modelC (turns OFF + clears flag).
    const apply = await request('PUT', `/api/profiles/${id}`, {
      reapply_rules: true,
      conflict_resolution: {
        [String(modelA)]: 'keep',
        [String(modelC)]: 'apply',
      },
    });
    expect(apply.status).toBe(200);

    const afterApply = chainRows(id);
    expect(afterApply.find(r => r.id === modelA)).toMatchObject({ enabled: 0, manual_override: 1 });
    expect(afterApply.find(r => r.id === modelB)).toMatchObject({ enabled: 1, manual_override: 0 });
    expect(afterApply.find(r => r.id === modelC)).toMatchObject({ enabled: 0, manual_override: 0 });
  });

  it('auto-adds matching new models on sync without overwriting manual overrides', async () => {
    const existing = addCatalogModel({ modelId: 'existing-128k', contextWindow: 128000 });
    const id = await createEmpty('sync-group');
    await request('PUT', `/api/profiles/${id}`, {
      filter_rules: [{ field: 'contextWindow', op: 'gte', value: 64000 }],
    });

    // Manually disable existing model.
    await request('POST', '/api/profiles/active', { profileId: id });
    await request('PUT', '/api/fallback', [
      { modelDbId: existing, priority: 1, enabled: false },
    ]);

    const newMatch = addCatalogModel({ modelId: 'new-128k', contextWindow: 128000 });
    const newSkip = addCatalogModel({ modelId: 'new-16k', contextWindow: 16000 });
    ensureModelInProfiles(getDb(), newMatch);
    ensureAllModelsInProfiles(getDb());

    const rows = chainRows(id);
    expect(rows.find(r => r.id === existing)).toMatchObject({ enabled: 0, manual_override: 1 });
    expect(rows.find(r => r.id === newMatch)).toMatchObject({ enabled: 1 });
    expect(rows.find(r => r.id === newSkip)).toBeUndefined();
  });

  it('keeps current models when all rules are cleared', async () => {
    addCatalogModel({ modelId: 'keep-me', contextWindow: 128000 });
    const id = await createEmpty('clear-rules');
    await request('PUT', `/api/profiles/${id}`, {
      filter_rules: [{ field: 'contextWindow', op: 'gte', value: 64000 }],
    });
    expect(enabledIds(id)).toEqual(['keep-me']);

    const cleared = await request('PUT', `/api/profiles/${id}`, {
      filter_rules: null,
    });
    expect(cleared.status).toBe(200);
    expect(enabledIds(id)).toEqual(['keep-me']);
  });
});
