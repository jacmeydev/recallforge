// ============================================================================
// RecallForge — Exam planning
// ============================================================================
// "¿Llego al examen?" For a subject and its exam date: how many cards are still
// unseen, how many new cards a day finish them before the exam (leaving the
// last days for review only), how long that takes a day at the learner's own
// pace, and how much they are predicted to remember on exam day right now.
// ============================================================================

import { z } from 'zod';
import { getDb } from './db';
import { deckScopeSql, effectiveExamDate, listDecks, resolveDeck } from './decks';
import { badRequest } from './errors';
import { retrievability } from './scheduler';
import { getSettings } from './settings';
import { averageSecondsPerCard } from './stats';
import { localDateTime, studyDay } from './time';
import type { CardRow } from './types';

export const ExamPlanSchema = z.object({
  deck: z.string().trim().min(1).max(300),
  /** YYYY-MM-DD; default: the exam date set on the subject (or a parent). */
  examDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Last days before the exam kept for review only (default 3, or fewer when the exam is close). */
  reviewDays: z.number().int().min(0).max(60).optional(),
});

/** Reviews a new card typically needs in its first weeks (learning steps and the first intervals). */
const REVIEWS_PER_NEW_CARD = 4;

export interface ExamPlan {
  deck: string;
  examDate: string;
  daysLeft: number;
  cards: { total: number; unseen: number; seen: number; suspended: number };
  /** Predicted share of the subject's cards remembered on exam day if studied as now (unseen = 0). */
  predictedRecallNow: number;
  plan: {
    learnDays: number;
    reviewOnlyDays: number;
    newCardsPerDay: number;
    /** Rough daily workload while learning (new cards plus their reviews and today's reviews of this subject). */
    estimatedMinutesPerDay: number;
    secondsPerCard: number;
  };
  /** The learner's current daily new-card limit (shared by every subject). */
  currentNewCardsPerDay: number;
  /** Plain advice, most important first. */
  advice: string[];
}

export function planExam(userId: string, input: unknown, now = new Date()): ExamPlan {
  const parsed = ExamPlanSchema.safeParse(input);
  if (!parsed.success) throw badRequest('Invalid exam plan request', parsed.error.issues);
  const settings = getSettings(userId);
  const deck = resolveDeck(userId, parsed.data.deck);
  const examDate = parsed.data.examDate ?? effectiveExamDate(listDecks(userId), deck.name);
  if (!examDate) throw badRequest(`"${deck.name}" has no exam date: pass exam_date or set it with update_deck`);
  const examAt = localDateTime(examDate, settings.dayStartHour, settings.timezone);
  const today = studyDay(now, settings.timezone, settings.dayStartHour);
  const daysLeft = Math.max(0, Math.round((examAt.getTime() - today.start.getTime()) / 86_400_000));
  if (examAt <= now) throw badRequest(`The exam date ${examDate} has already passed`);

  const scope = deckScopeSql(userId, deck.name);
  const rows = getDb()
    .prepare(`SELECT c.* FROM cards c WHERE c.user_id = @userId AND c.status = 'active' AND ${scope.sql}`)
    .all({ userId, ...scope.params }) as CardRow[];
  const active = rows.filter((row) => !row.suspended);
  const unseen = active.filter((row) => row.state === 'new').length;
  const dueToday = active.filter((row) => row.state !== 'new' && new Date(row.due_at) < today.end).length;
  const predicted = active.length ? active.reduce((sum, row) => sum + (retrievability(row, settings, examAt) ?? 0), 0) / active.length : 0;

  const reviewOnlyDays = Math.min(parsed.data.reviewDays ?? 3, Math.max(0, daysLeft - 1));
  const learnDays = Math.max(1, daysLeft - reviewOnlyDays);
  const newCardsPerDay = Math.ceil(unseen / learnDays);
  const secondsPerCard = averageSecondsPerCard(userId, now);
  const estimatedMinutesPerDay = Math.round(((newCardsPerDay * (1 + REVIEWS_PER_NEW_CARD) + dueToday) * secondsPerCard) / 60);

  const advice: string[] = [];
  if (unseen === 0) advice.push('Every card has been seen: study the daily reviews, and in the last days use exam mode (mode "exam").');
  else {
    advice.push(`Learn about ${newCardsPerDay} new cards a day for ${learnDays} day(s) to see all ${unseen} before the exam.`);
    if (newCardsPerDay > settings.newCardsPerDay) {
      advice.push(
        `The daily new-card limit is ${settings.newCardsPerDay} (for all subjects): raise it to at least ${newCardsPerDay} with update_settings, or study this subject first.`
      );
    }
    if (estimatedMinutesPerDay > 180) {
      advice.push('That is a heavy load: prioritise the high-yield cards (tags) and suspend or leave the rest for later.');
    }
  }
  if (reviewOnlyDays > 0) advice.push(`Keep the last ${reviewOnlyDays} day(s) for review only, with mode "exam" (weakest cards for exam day first).`);
  if (daysLeft <= 1) advice.push('The exam is tomorrow or today: do not start new cards; use mode "exam" on what you have seen.');

  return {
    deck: deck.name,
    examDate,
    daysLeft,
    cards: { total: rows.length, unseen, seen: active.length - unseen, suspended: rows.length - active.length },
    predictedRecallNow: Math.round(predicted * 1000) / 1000,
    plan: { learnDays, reviewOnlyDays, newCardsPerDay, estimatedMinutesPerDay, secondsPerCard },
    currentNewCardsPerDay: settings.newCardsPerDay,
    advice,
  };
}
