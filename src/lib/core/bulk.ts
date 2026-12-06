// ============================================================================
// RecallForge — Bulk card operations and tags
// ============================================================================
// What an agent needs to reorganise a collection in one call: suspend or
// reactivate, move to another subject, add/remove/rename tags, forget cards
// (start them again as new) or move their next review. Content changes go
// through updateCard, so each one is a revision that can be reverted.
// ============================================================================

import { z } from 'zod';
import { getDb, nowIso } from './db';
import { badRequest } from './errors';
import { deckScopeSql } from './decks';
import { normalizeTags, SearchCardsSchema, searchCards, tagFilterSql, updateCard } from './cards';

const MAX_CARDS = 5000;

export const BulkUpdateSchema = z
  .object({
    /** The cards: by id, or every card matching a search (query, deck, tag, state, documentId). */
    cardIds: z.array(z.string().trim().min(1)).min(1).max(MAX_CARDS).optional(),
    filter: SearchCardsSchema.omit({ limit: true, offset: true }).optional(),
    suspended: z.boolean().optional(),
    /** Move to this subject (created if missing). */
    deck: z.string().trim().min(1).max(300).optional(),
    addTags: z.array(z.string()).max(50).optional(),
    removeTags: z.array(z.string()).max(50).optional(),
    /** Forget: the cards start again as new (their review history is kept). */
    reset: z.boolean().optional(),
    /** Next review in this many days (0 = today). Cards never studied are left as they are. */
    dueInDays: z.number().int().min(0).max(3650).optional(),
    /** Only report which cards would change. */
    dryRun: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.cardIds || v.filter, 'Give card_ids or a filter')
  .refine(
    (v) => [v.suspended, v.deck, v.addTags, v.removeTags, v.reset, v.dueInDays].some((x) => x !== undefined),
    'Nothing to change: give suspended, deck, add_tags, remove_tags, reset or due_in_days'
  )
  .refine((v) => !(v.reset && v.dueInDays !== undefined), 'reset and due_in_days cannot be combined');

export interface BulkUpdateResult {
  matched: number;
  changed: number;
  dryRun: boolean;
  /** A sample of the matched cards (id, front, deck), to show the learner. */
  sample: Array<{ id: string; front: string; deck: string }>;
  notFound: string[];
  /** Cards left as they were, and why (e.g. new cards for due_in_days). */
  skipped: Array<{ id: string; reason: string }>;
}

function selectCards(userId: string, input: z.infer<typeof BulkUpdateSchema>) {
  const db = getDb();
  if (input.cardIds) {
    const rows = db
      .prepare(
        `SELECT c.id, c.front, c.state, d.name AS deck FROM cards c JOIN decks d ON d.id = c.deck_id
         WHERE c.user_id = @userId AND c.id IN (SELECT value FROM json_each(@ids))`
      )
      .all({ userId, ids: JSON.stringify(input.cardIds) }) as Array<{ id: string; front: string; state: string; deck: string }>;
    const found = new Set(rows.map((r) => r.id));
    return { rows, notFound: input.cardIds.filter((id) => !found.has(id)) };
  }
  const rows: Array<{ id: string; front: string; state: string; deck: string }> = [];
  for (let offset = 0; ; offset += 500) {
    const page = searchCards(userId, { ...input.filter, limit: 500, offset });
    rows.push(...page.cards.map((c) => ({ id: c.id, front: c.front, state: c.state, deck: c.deck.name })));
    if (rows.length > MAX_CARDS) throw badRequest(`More than ${MAX_CARDS} cards match: narrow the filter`);
    if (page.cards.length < 500) break;
  }
  return { rows, notFound: [] };
}

export function bulkUpdateCards(userId: string, input: unknown, editSource: 'agent' | 'web' | 'api' = 'api', now = new Date()): BulkUpdateResult {
  const parsed = BulkUpdateSchema.safeParse(input);
  if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid bulk update', parsed.error.issues);
  const data = parsed.data;
  const { rows, notFound } = selectCards(userId, data);
  const result: BulkUpdateResult = {
    matched: rows.length,
    changed: 0,
    dryRun: Boolean(data.dryRun),
    sample: rows.slice(0, 10).map(({ id, front, deck }) => ({ id, front, deck })),
    notFound,
    skipped: [],
  };
  if (data.dryRun || rows.length === 0) return result;

  const db = getDb();
  const stamp = nowIso();
  const add = normalizeTags(data.addTags);
  const remove = new Set(normalizeTags(data.removeTags).map((t) => t.toLowerCase()));
  db.transaction(() => {
    for (const row of rows) {
      let changed = false;
      if (data.deck || add.length || remove.size) {
        const current = db.prepare(`SELECT tags FROM cards WHERE id = ?`).get(row.id) as { tags: string };
        const tags = (JSON.parse(current.tags) as string[]).filter((t) => !remove.has(t.toLowerCase()));
        for (const tag of add) if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
        updateCard(userId, row.id, { tags, ...(data.deck ? { deck: data.deck } : {}) }, editSource, data.reason);
        changed = true;
      }
      if (data.suspended !== undefined) {
        changed = db.prepare(`UPDATE cards SET suspended = ?, updated_at = ? WHERE id = ? AND suspended != ?`).run(data.suspended ? 1 : 0, stamp, row.id, data.suspended ? 1 : 0).changes > 0 || changed;
      }
      if (data.reset) {
        db.prepare(
          `UPDATE cards SET state = 'new', due_at = ?, stability = 0, difficulty = 0, elapsed_days = 0, scheduled_days = 0, reps = 0, lapses = 0,
             learning_steps = 0, last_review_at = NULL, updated_at = ? WHERE id = ?`
        ).run(stamp, stamp, row.id);
        changed = true;
      }
      if (data.dueInDays !== undefined) {
        if (row.state === 'new') result.skipped.push({ id: row.id, reason: 'never studied (new cards follow the daily new-card limit)' });
        else {
          const due = new Date(now.getTime() + data.dueInDays * 86_400_000).toISOString();
          db.prepare(`UPDATE cards SET due_at = ?, scheduled_days = ?, updated_at = ? WHERE id = ?`).run(due, data.dueInDays, stamp, row.id);
          changed = true;
        }
      }
      if (changed) result.changed++;
    }
  })();
  return result;
}

export interface TagCount {
  tag: string;
  cards: number;
  /** Cards due today with this tag. */
  due: number;
}

/** Every tag in use (optionally within a subject), with how many cards carry it. */
export function listTags(userId: string, deck?: string, now = new Date()): TagCount[] {
  const where = ['c.user_id = @userId', `c.status = 'active'`];
  const params: Record<string, unknown> = { userId, now: now.toISOString() };
  if (deck) {
    const scope = deckScopeSql(userId, deck);
    where.push(scope.sql);
    Object.assign(params, scope.params);
  }
  const rows = getDb()
    .prepare(
      `SELECT t.value AS tag, COUNT(*) AS cards,
              SUM(CASE WHEN c.suspended = 0 AND c.state != 'new' AND c.due_at <= @now THEN 1 ELSE 0 END) AS due
       FROM cards c, json_each(c.tags) t WHERE ${where.join(' AND ')}
       GROUP BY t.value COLLATE NOCASE ORDER BY t.value COLLATE NOCASE`
    )
    .all(params) as TagCount[];
  return rows;
}

/** Rename a tag (and its "tag::child" subtags) on every card. */
export function renameTag(userId: string, from: string, to: string, editSource: 'agent' | 'web' | 'api' = 'api'): { changed: number } {
  const source = from.trim();
  const target = normalizeTags([to])[0];
  if (!source || !target) throw badRequest('Give the tag to rename and its new name');
  const rows = getDb()
    .prepare(`SELECT c.id, c.tags FROM cards c WHERE c.user_id = @userId AND ${tagFilterSql('@tag')}`)
    .all({ userId, tag: source }) as Array<{ id: string; tags: string }>;
  const lower = source.toLowerCase();
  getDb().transaction(() => {
    for (const row of rows) {
      const tags = (JSON.parse(row.tags) as string[]).map((t) =>
        t.toLowerCase() === lower ? target : t.toLowerCase().startsWith(`${lower}::`) ? `${target}${t.slice(source.length)}` : t
      );
      updateCard(userId, row.id, { tags: [...new Set(tags)] }, editSource, `Tag renamed: ${source} → ${target}`);
    }
  })();
  return { changed: rows.length };
}
