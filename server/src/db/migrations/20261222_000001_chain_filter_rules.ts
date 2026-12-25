// Migration: composable filter rules and manual override tracking for named chains
// Created: 2026-12-22
//
// DOWN: reversible (DROP COLUMN)
//
// `profiles.filter_rules` stores a JSON array of composable FilterRule objects.
// `profile_models.manual_override` marks rows whose enabled state was toggled
// manually by the user so re-filtering surfaces them for conflict review and
// background catalog sync never overwrites them.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'profiles', 'filter_rules')) {
    db.prepare('ALTER TABLE profiles ADD COLUMN filter_rules TEXT').run();
  }
  if (!hasColumn(db, 'profile_models', 'manual_override')) {
    db.prepare('ALTER TABLE profile_models ADD COLUMN manual_override INTEGER NOT NULL DEFAULT 0').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'profiles', 'filter_rules')) {
    db.prepare('ALTER TABLE profiles DROP COLUMN filter_rules').run();
  }
  if (hasColumn(db, 'profile_models', 'manual_override')) {
    db.prepare('ALTER TABLE profile_models DROP COLUMN manual_override').run();
  }
}
