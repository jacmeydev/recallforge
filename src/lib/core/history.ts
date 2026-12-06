// ============================================================================
// RecallForge — Review history
// ============================================================================
// What was studied in a period (today, this week, a date range), for a subject,
// a tag or one card: totals, accuracy, time, per-subject breakdown, the cards
// that were failed and the reviews themselves. Lets an agent summarise a
// session, spot repeated mistakes or answer "¿qué estudié esta semana?".
// ============================================================================

import { z } from 'zod';
import { getDb } from './db';
import { deckScopeSql } from './decks';
import { badRequest } from './errors';
import { questionOf, tagFilterSql } from './cards';
import { getSettings } from './settings';
import { localDateTime, studyDay } from './time';
import type { CardRow, Rating } from './types';

export const HistorySchema = z.object({
  /** today (default), yesterday, week (last 7 study days), month (last 30) or all. Ignored when from is given. */
  period: z.enum(['today', 'yesterday', 'week', 'month', 'all']).optional(),
  /** ISO date-time, or a date (YYYY-MM-DD: from the start of that study day). */
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  deck: z.string().trim().min(1).max(300).optional(),
  tag: z.string().trim().min(1).max(100).optional(),
  cardId: z.string().trim().min(1).optional(),
  /** Only reviews with this rating (e.g. "again" for mistakes). */
  rating: z.enum(['again', 'hard', 'good', 'easy']).optional(),
  /** Count multiple choice / true-false practice too (default true). */
  includePractice: z.boolean().optional(),
  /** How many individual reviews to list, newest first (default 50, 0 = summary only). */
  limit: z.number().int().min(0).max(500).optional(),
});

export interface ReviewHistory {
  from: string | null;
  to: string;
  summary: {
    reviews: number;
    cards: number;
    /** Share of answers that were not "again". */
    accuracy: number | null;
    ratings: Record<Rating, number>;
    minutes: number;
    practice: number;
    studyDays: number;
  };
  byDeck: Array<{ deck: string; reviews: number; accuracy: number | null }>;
  /** Cards failed in the period, most failed first. */
  failedCards: Array<{ id: string; deck: string; question: string; failures: number; lastAnswer: string | null }>;
  reviews: Array<{
    reviewedAt: string;
    cardId: string;
    deck: string;
    question: string;
    rating: Rating;
    mode: string;
    format: string;
    answer: string | null;
    feedback: string | null;
    durationMs: number | null;
    source: string;
  }>;
}

export function getReviewHistory(userId: string, input: unknown = {}, now = new Date()): ReviewHistory {
  const parsed = HistorySchema.safeParse(input ?? {});
  if (!parsed.success) throw badRequest('Invalid history filter', parsed.error.issues);
  const f = parsed.data;
  const settings = getSettings(userId);
  const today = studyDay(now, settings.timezone, settings.dayStartHour);
  const parseMoment = (value: string, field: string): Date => {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? localDateTime(value, settings.dayStartHour, settings.timezone) : new Date(value);
    if (Number.isNaN(date.getTime())) throw badRequest(`${field} must be a date (YYYY-MM-DD) or an ISO date-time`);
    return date;
  };
  let from: Date | null = null;
  let to = f.to ? parseMoment(f.to, 'to') : now;
  if (f.from) from = parseMoment(f.from, 'from');
  else {
    switch (f.period ?? (f.cardId ? 'all' : 'today')) {
      case 'today':
        from = today.start;
        break;
      case 'yesterday':
        from = studyDay(now, settings.timezone, settings.dayStartHour, -1).start;
        if (!f.to) to = today.start;
        break;
      case 'week':
        from = studyDay(now, settings.timezone, settings.dayStartHour, -6).start;
        break;
      case 'month':
        from = studyDay(now, settings.timezone, settings.dayStartHour, -29).start;
        break;
      case 'all':
        from = null;
    }
  }

  const where = ['r.user_id = @userId', 'r.reviewed_at <= @to'];
  const params: Record<string, unknown> = { userId, to: to.toISOString() };
  if (from) {
    where.push('r.reviewed_at >= @from');
    params.from = from.toISOString();
  }
  if (f.deck) {
    const scope = deckScopeSql(userId, f.deck);
    where.push(scope.sql);
    Object.assign(params, scope.params);
  }
  if (f.tag) {
    where.push(tagFilterSql('@tag'));
    params.tag = f.tag;
  }
  if (f.cardId) {
    where.push('r.card_id = @cardId');
    params.cardId = f.cardId;
  }
  if (f.rating) {
    where.push('r.rating = @rating');
    params.rating = f.rating;
  }
  if (f.includePractice === false) where.push(`r.mode != 'practice'`);
  const base = `FROM review_logs r JOIN cards c ON c.id = r.card_id JOIN decks d ON d.id = c.deck_id WHERE ${where.join(' AND ')}`;
  const db = getDb();

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS reviews, COUNT(DISTINCT r.card_id) AS cards,
              SUM(r.rating = 'again') AS again, SUM(r.rating = 'hard') AS hard, SUM(r.rating = 'good') AS good, SUM(r.rating = 'easy') AS easy,
              COALESCE(SUM(MIN(COALESCE(r.duration_ms, 0), 300000)), 0) AS ms, SUM(r.mode = 'practice') AS practice,
              COUNT(DISTINCT substr(r.reviewed_at, 1, 10)) AS days
       ${base}`
    )
    .get(params) as Record<string, number | null>;
  const reviews = Number(totals.reviews ?? 0);
  const ratings = { again: Number(totals.again ?? 0), hard: Number(totals.hard ?? 0), good: Number(totals.good ?? 0), easy: Number(totals.easy ?? 0) };
  const byDeck = (
    db.prepare(`SELECT d.name AS deck, COUNT(*) AS reviews, SUM(r.rating != 'again') AS ok ${base} GROUP BY d.id ORDER BY reviews DESC`).all(params) as Array<{
      deck: string;
      reviews: number;
      ok: number;
    }>
  ).map((row) => ({ deck: row.deck, reviews: row.reviews, accuracy: row.reviews ? Math.round((row.ok / row.reviews) * 100) / 100 : null }));

  type Row = CardRow & { failures?: number; last_answer?: string | null };
  const failed = db
    .prepare(
      `SELECT c.*, d.name AS deck_name, COUNT(*) AS failures,
              (SELECT r2.answer FROM review_logs r2 WHERE r2.card_id = c.id AND r2.rating = 'again' ORDER BY r2.reviewed_at DESC LIMIT 1) AS last_answer
       ${base} AND r.rating = 'again' GROUP BY c.id ORDER BY failures DESC, MAX(r.reviewed_at) DESC LIMIT 50`
    )
    .all(params) as Row[];

  const list = (f.limit ?? 50) > 0
    ? (db
        .prepare(
          `SELECT c.*, d.name AS deck_name, r.reviewed_at AS r_at, r.rating AS r_rating, r.mode AS r_mode, r.format AS r_format, r.answer AS r_answer,
                  r.feedback AS r_feedback, r.duration_ms AS r_ms, r.source AS r_source
           ${base} ORDER BY r.reviewed_at DESC LIMIT @limit`
        )
        .all({ ...params, limit: f.limit ?? 50 }) as Array<CardRow & Record<string, unknown>>)
    : [];

  return {
    from: from?.toISOString() ?? null,
    to: to.toISOString(),
    summary: {
      reviews,
      cards: Number(totals.cards ?? 0),
      accuracy: reviews ? Math.round(((reviews - ratings.again) / reviews) * 100) / 100 : null,
      ratings,
      minutes: Math.round(Number(totals.ms ?? 0) / 60000),
      practice: Number(totals.practice ?? 0),
      studyDays: Number(totals.days ?? 0),
    },
    byDeck,
    failedCards: failed.map((row) => ({
      id: row.id,
      deck: row.deck_name,
      question: questionOf(row),
      failures: Number(row.failures),
      lastAnswer: row.last_answer ?? null,
    })),
    reviews: list.map((row) => ({
      reviewedAt: String(row.r_at),
      cardId: row.id,
      deck: row.deck_name,
      question: questionOf(row),
      rating: row.r_rating as Rating,
      mode: String(row.r_mode),
      format: String(row.r_format),
      answer: (row.r_answer as string | null) ?? null,
      feedback: (row.r_feedback as string | null) ?? null,
      durationMs: (row.r_ms as number | null) ?? null,
      source: String(row.r_source),
    })),
  };
}
