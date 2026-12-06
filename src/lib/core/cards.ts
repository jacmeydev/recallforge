// ============================================================================
// RecallForge — Cards
// ============================================================================
// A card is one question/answer pair with its own FSRS memory state.
// ============================================================================

import { z } from 'zod';
import { genId, getDb, nowIso } from './db';
import { deckScopeSql, getOrCreateDeck } from './decks';
import { badRequest, notFound } from './errors';
import { getSettings } from './settings';
import { checkCardQuality } from './quality';
import { clozeAnswer, clozeOrdinals, clozePlain, clozeQuestion, clozeRevealed, isCloze } from './cloze';
import { occlusionAnswer, occlusionForQuestion, occlusionOrdinals } from './occlusion';
import { containsLoosely, contentWords, similarity } from './text';
import { retrievability } from './scheduler';
import type { Card, CardKind, CardRow, Occlusion, OcclusionShape, QuestionCard, StudySettings } from './types';

const tagsSchema = z.array(z.string().trim().min(1).max(100)).max(30);

const unit = z.number().min(0).max(1);

/** Image occlusion: an image and the regions to hide, in coordinates relative to the image (0–1). */
export const OcclusionInputSchema = z.object({
  /** The image: its media id, "media:ID" or the ![…](media:ID) markdown from add_image. */
  image: z.string().trim().min(1),
  regions: z
    .array(
      z.object({
        /** Name of the structure under the region (the answer). */
        label: z.string().trim().max(300).optional(),
        shape: z.enum(['rect', 'ellipse', 'polygon']).optional(),
        left: unit.optional(),
        top: unit.optional(),
        width: unit.optional(),
        height: unit.optional(),
        points: z.array(z.tuple([unit, unit])).min(3).max(100).optional(),
        /** Regions with the same group are asked together in one card (default: one card per region). */
        group: z.number().int().min(1).max(500).optional(),
      })
    )
    .min(1)
    .max(200),
  /** true (default): cover every region and ask one; false: cover only the region asked. */
  hideAll: z.boolean().optional(),
});

export const CardInputSchema = z.object({
  /**
   * Question, or a cloze text such as "La {{c1::protamina}} revierte la {{c2::heparina}}" (one card per cN).
   * For image occlusion: an optional heading shown above the image.
   */
  front: z.string().trim().max(8000).default(''),
  /** Image occlusion card(s): one card per region or group. */
  occlusion: OcclusionInputSchema.optional(),
  /** Answer. Optional for cloze cards, where it holds extra notes shown after answering. */
  back: z.string().trim().max(8000).optional(),
  explanation: z.string().trim().max(8000).optional(),
  source: z.string().trim().max(500).optional(),
  /** Exact passage of the source the card is based on (shown to the learner, checked against the document). */
  excerpt: z.string().trim().max(2000).optional(),
  tags: tagsSchema.optional(),
  deck: z.string().trim().min(1).max(300).optional(),
  /** Index of the document part (page, slide, section) the card comes from. */
  documentPart: z.number().int().min(0).optional(),
});

export const AddCardsSchema = z.object({
  deck: z.string().trim().min(1).max(300).optional(),
  cards: z.array(CardInputSchema).min(1).max(500),
  allowDuplicates: z.boolean().optional(),
  /** Source document; its default deck is used when no deck is given. */
  documentId: z.string().trim().min(1).optional(),
  /** Create the cards as drafts that the learner approves before studying them. */
  draft: z.boolean().optional(),
  /** Only check (duplicates, contradictions, quality, sources) without saving anything. */
  dryRun: z.boolean().optional(),
});

export const ApproveCardsSchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(1000).optional(),
    documentId: z.string().min(1).optional(),
    deck: z.string().trim().min(1).max(300).optional(),
  })
  .refine((value) => value.ids || value.documentId || value.deck, 'Provide ids, documentId or deck');

export const CardPatchSchema = z
  .object({
    front: z.string().trim().max(4000),
    back: z.string().trim().max(8000),
    explanation: z.string().trim().max(8000),
    source: z.string().trim().max(500),
    excerpt: z.string().trim().max(2000),
    tags: tagsSchema,
    deck: z.string().trim().min(1).max(300),
    suspended: z.boolean(),
    /**
     * Image occlusion cards: the new regions (the image may be left out to keep it).
     * Give each existing region its `group` (its number) so it keeps its review history;
     * new regions get the next free number, and a number that disappears suspends its card.
     */
    occlusion: OcclusionInputSchema.extend({ image: z.string().trim().min(1).optional() }),
  })
  .partial();

export const SearchCardsSchema = z.object({
  query: z.string().trim().max(500).optional(),
  deck: z.string().trim().max(300).optional(),
  tag: z.string().trim().max(100).optional(),
  documentId: z.string().trim().max(100).optional(),
  state: z.enum(['new', 'learning', 'review', 'suspended', 'due', 'leech', 'draft']).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional(),
});

export const CARD_SELECT = `SELECT c.*, d.name AS deck_name, doc.title AS document_title, dp.label AS document_label
  FROM cards c
  JOIN decks d ON d.id = c.deck_id
  LEFT JOIN documents doc ON doc.id = c.document_id
  LEFT JOIN document_parts dp ON dp.document_id = c.document_id AND dp.idx = c.document_part`;

export function normalizeTags(tags: string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim().replace(/\s+/g, ' ');
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    result.push(tag);
  }
  return result;
}

function parseTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : [];
  } catch {
    return [];
  }
}

function normalizeFront(front: string): string {
  return front.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Accepts a media id, "media:ID" or ![…](media:ID) and checks the image exists. */
function resolveMediaRef(userId: string, ref: string, index: number): string {
  const id = /media:([A-Za-z0-9-]+)/.exec(ref)?.[1] ?? ref.trim();
  const row = getDb().prepare(`SELECT mime_type FROM media WHERE user_id = ? AND id = ?`).get(userId, id) as { mime_type: string } | undefined;
  if (!row || !row.mime_type.startsWith('image/')) throw badRequest(`Card ${index}: image ${ref} not found (upload it first with add_image)`);
  return id;
}

/** Duplicate key: the question text, plus the deletion number for cloze cards. */
function frontKey(front: string, ord: number | null | undefined): string {
  return ord ? `${normalizeFront(front)}#c${ord}` : normalizeFront(front);
}

/** Cloze-specific checks (the basic question/answer heuristics do not apply). */
function checkClozeQuality(text: string): string[] {
  const issues: string[] = [];
  const ords = clozeOrdinals(text);
  if (ords.length > 8) issues.push(`This note has ${ords.length} deletions; split it so each card tests one idea.`);
  for (const ord of ords) {
    const answer = clozeAnswer(text, ord);
    if (answer.length > 80) issues.push(`Deletion c${ord} is long (${answer.length} characters); hide a key term, not a sentence.`);
  }
  if (clozePlain(text).length > 600) issues.push('The cloze text is long; keep only the context needed to answer.');
  return issues;
}

export function parseOcclusion(raw: string | null | undefined): Occlusion | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Occlusion;
  } catch {
    return null;
  }
}

/** The answer the learner must produce (cloze: this card's deleted text; occlusion: the names of the hidden regions). */
export function answerOf(row: Pick<CardRow, 'front' | 'back' | 'kind' | 'cloze_ord'> & { occlusion?: string | null }): string {
  if (row.kind === 'cloze') return clozeAnswer(row.front, row.cloze_ord ?? 1);
  if (row.kind === 'occlusion') {
    const occlusion = parseOcclusion(row.occlusion);
    return (occlusion && occlusionAnswer(occlusion, row.cloze_ord ?? 1)) || '';
  }
  return row.back;
}

/** The question as asked (cloze: with this card's deletion hidden; occlusion: the heading and what to name). */
export function questionOf(row: Pick<CardRow, 'front' | 'kind' | 'cloze_ord'>): string {
  if (row.kind === 'cloze') return clozeQuestion(row.front, row.cloze_ord ?? 1);
  if (row.kind === 'occlusion') {
    const ask = `¿Qué hay bajo la región marcada (${row.cloze_ord ?? 1})?`;
    return row.front ? `${row.front}\n${ask}` : ask;
  }
  return row.front;
}

/** Media ids a card shows (in its text or as its occlusion image). */
export function cardImageTexts(card: { front?: string; back?: string; explanation?: string; revealed?: string; occlusion?: { image: string } | null }): string[] {
  return [card.front, card.back, card.explanation, card.revealed, card.occlusion ? `![](media:${card.occlusion.image})` : undefined].filter(
    (text): text is string => Boolean(text)
  );
}

export function toQuestion(row: CardRow): QuestionCard {
  return {
    id: row.id,
    deck: { id: row.deck_id, name: row.deck_name },
    kind: row.kind ?? 'basic',
    front: questionOf(row),
    ...(row.kind === 'occlusion' && parseOcclusion(row.occlusion)
      ? { occlusion: occlusionForQuestion(parseOcclusion(row.occlusion)!, row.cloze_ord ?? 1) }
      : {}),
    tags: parseTags(row.tags),
    state: row.state,
    reps: row.reps,
    lapses: row.lapses,
    suggestRephrase: row.state === 'review' && row.reps >= REPHRASE_AFTER_REPS,
  };
}

/** After this many successful reviews, agents should vary the wording of the question. */
export const REPHRASE_AFTER_REPS = 4;

export function toCard(row: CardRow, settings: StudySettings, now = new Date()): Card {
  const cloze = row.kind === 'cloze';
  const occlusion = row.kind === 'occlusion' ? parseOcclusion(row.occlusion) : null;
  return {
    ...toQuestion(row),
    back: answerOf(row) || (occlusion ? row.back : ''),
    ...(occlusion
      ? { occlusion: { ...occlusion, ord: row.cloze_ord ?? 1 }, occlusionNote: { heading: row.front, extra: row.back, noteId: row.note_id ?? null } }
      : {}),
    ...(cloze
      ? {
          revealed: clozeRevealed(row.front, row.cloze_ord ?? 1),
          cloze: { text: row.front, extra: row.back, ord: row.cloze_ord ?? 1, noteId: row.note_id ?? null },
        }
      : {}),
    explanation: row.explanation,
    source: row.source,
    excerpt: row.excerpt ?? '',
    dueAt: row.due_at,
    stability: Math.round(row.stability * 100) / 100,
    difficulty: Math.round(row.difficulty * 100) / 100,
    retrievability: retrievability(row, settings, now),
    lastReviewAt: row.last_review_at,
    suspended: row.suspended === 1,
    status: row.status ?? 'active',
    document:
      row.document_id && row.document_title
        ? { id: row.document_id, title: row.document_title, part: row.document_part, label: row.document_label ?? null }
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getCardRow(userId: string, id: string): CardRow {
  const row = getDb().prepare(`${CARD_SELECT} WHERE c.user_id = ? AND c.id = ?`).get(userId, id) as CardRow | undefined;
  if (!row) throw notFound('Card', id);
  return row;
}

export function getCard(userId: string, id: string): Card {
  return toCard(getCardRow(userId, id), getSettings(userId));
}

export interface AddCardsResult {
  created: Array<{ id: string; deck: string; front: string }>;
  skipped: Array<{ index: number; front: string; reason: string; existingCardId?: string }>;
  /** Possible problems (quality, near-duplicates, contradictions, sources). The cards were still created unless dryRun. */
  warnings: Array<{ index: number; cardId: string | null; front: string; issues: string[] }>;
  decksCreated: string[];
  status: 'active' | 'draft';
  dryRun: boolean;
}

class DryRunRollback extends Error {}

interface SimilarCard {
  id: string;
  front: string;
  back: string;
  frontWords: Set<string>;
  backWords: Set<string>;
}

/**
 * Existing cards of one top-level subject, indexed by word so each new card is
 * only compared with cards that share vocabulary (fast on large collections).
 */
/** Singular and plural count as the same word ("antídotos" ≈ "antídoto", "nervios" ≈ "nervio"). */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith('es') && !/[aeiou]es$/.test(word)) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('s')) return word.slice(0, -1);
  return word;
}

const stems = (text: string) => new Set(contentWords(text).map(stem));

class SimilarityIndex {
  private cards: SimilarCard[] = [];
  private byWord = new Map<string, number[]>();

  add(card: Omit<SimilarCard, 'frontWords' | 'backWords'>) {
    const indexed: SimilarCard = { ...card, frontWords: stems(card.front), backWords: stems(card.back) };
    const position = this.cards.push(indexed) - 1;
    for (const word of indexed.frontWords) {
      const list = this.byWord.get(word);
      if (list) list.push(position);
      else this.byWord.set(word, [position]);
    }
  }

  /** Words that appear in many questions of the subject ("pregunta", "mecanismo"…) say little: they weigh less. */
  private weight(word: string): number {
    // A word never seen before weighs like a rare one, not more (one new word must not hide a duplicate).
    const df = Math.max(1, this.byWord.get(word)?.length ?? 0);
    return Math.log((this.cards.length + 1) / (df + 1)) + 1;
  }

  private weightedSimilarity(a: Set<string>, b: Set<string>): number {
    let shared = 0;
    let total = 0;
    for (const word of new Set([...a, ...b])) {
      const w = this.weight(word);
      total += w;
      if (a.has(word) && b.has(word)) shared += w;
    }
    return total > 0 ? shared / total : 0;
  }

  /** Near-duplicates (same question and answer) and contradictions (same question, different answer). */
  check(front: string, back: string): string[] {
    const frontWords = stems(front);
    const backWords = stems(back);
    // Candidates come from the distinctive words of the question (common ones would match everything).
    const common = Math.max(50, this.cards.length * 0.1);
    let keys = [...frontWords].filter((word) => (this.byWord.get(word)?.length ?? 0) <= common);
    if (keys.length === 0) keys = [...frontWords];
    const candidates = new Set<number>();
    for (const word of keys) for (const position of this.byWord.get(word) ?? []) candidates.add(position);
    const issues: string[] = [];
    for (const position of candidates) {
      const other = this.cards[position];
      if (similarity(frontWords, other.frontWords) < 0.5 || this.weightedSimilarity(frontWords, other.frontWords) < 0.5) continue;
      const sameAnswer =
        similarity(backWords, other.backWords) >= 0.5 || containsLoosely(back, other.back) || containsLoosely(other.back, back);
      issues.push(
        sameAnswer
          ? `Near-duplicate of card ${other.id}: "${other.front}"`
          : `Possible contradiction with card ${other.id}: similar question "${other.front}" has a different answer "${other.back}". Check which one is right.`
      );
      if (issues.length >= 3) break;
    }
    return issues;
  }
}

export function addCards(userId: string, input: unknown): AddCardsResult {
  const parsed = AddCardsSchema.safeParse(input);
  if (!parsed.success) throw badRequest('Invalid cards', parsed.error.issues);
  const { cards, allowDuplicates, documentId, dryRun } = parsed.data;
  const status = parsed.data.draft ? 'draft' : 'active';
  const db = getDb();

  const document = documentId
    ? (db
        .prepare(
          `SELECT doc.id, doc.title, doc.parts, d.name AS deck_name FROM documents doc
           LEFT JOIN decks d ON d.id = doc.deck_id WHERE doc.user_id = ? AND doc.id = ?`
        )
        .get(userId, documentId) as { id: string; title: string; parts: number; deck_name: string | null } | undefined)
    : undefined;
  if (documentId && !document) throw notFound('Document', documentId);
  const defaultDeck = parsed.data.deck ?? document?.deck_name ?? undefined;

  for (const [index, card] of cards.entries()) {
    if (!card.deck && !defaultDeck) throw badRequest(`Card ${index} has no deck (set "deck" on the request or the card)`);
    if (card.occlusion) {
      card.occlusion.image = resolveMediaRef(userId, card.occlusion.image, index);
      for (const region of card.occlusion.regions) {
        const box = region.left !== undefined && region.top !== undefined && region.width !== undefined && region.height !== undefined;
        if (region.shape === 'polygon' ? !region.points : !box) {
          throw badRequest(`Card ${index}: every region needs left, top, width and height (0–1), or points for a polygon`);
        }
      }
    } else if (!card.front) throw badRequest(`Card ${index} needs a front`);
    else if (!card.back && !isCloze(card.front)) throw badRequest(`Card ${index} needs a back (answer), or cloze deletions like {{c1::…}} in front`);
    if (card.documentPart !== undefined && (!document || card.documentPart >= document.parts)) {
      throw badRequest(`Card ${index} has an invalid documentPart`);
    }
  }

  const result: AddCardsResult = { created: [], skipped: [], warnings: [], decksCreated: [], status, dryRun: Boolean(dryRun) };
  const insert = db.prepare(`
    INSERT INTO cards (id, user_id, deck_id, front, back, explanation, source, excerpt, tags, state, due_at, status, document_id, document_part,
      kind, cloze_ord, note_id, occlusion, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const partRow = db.prepare(`SELECT label, text FROM document_parts WHERE document_id = ? AND idx = ?`);

  // One similarity index per top-level subject ("Medicina" for "Medicina::Farmacología").
  const indexes = new Map<string, SimilarityIndex>();
  const indexFor = (deckName: string) => {
    const root = deckName.split('::')[0];
    let index = indexes.get(root.toLowerCase());
    if (!index) {
      index = new SimilarityIndex();
      const rows = db
        .prepare(
          `SELECT c.id, c.front, c.back FROM cards c JOIN decks d ON d.id = c.deck_id
           WHERE c.user_id = ? AND (d.name = ? OR substr(d.name, 1, ?) = ?)`
        )
        .all(userId, root, root.length + 2, `${root}::`) as Array<{ id: string; front: string; back: string }>;
      for (const row of rows) {
        if (isCloze(row.front)) index.add({ id: row.id, front: clozePlain(row.front), back: clozePlain(row.front) });
        else index.add(row);
      }
      indexes.set(root.toLowerCase(), index);
    }
    return index;
  };

  const write = db.transaction(() => {
    const fronts = new Map<string, Map<string, string>>();
    const frontsFor = (deckId: string) => {
      let map = fronts.get(deckId);
      if (!map) {
        map = new Map();
        const rows = db.prepare(`SELECT id, front, cloze_ord, kind, occlusion FROM cards WHERE deck_id = ?`).all(deckId) as Array<{
          id: string;
          front: string;
          cloze_ord: number | null;
          kind: CardKind;
          occlusion: string | null;
        }>;
        for (const row of rows) {
          const text = row.kind === 'occlusion' ? `${row.front}|occlusion:${parseOcclusion(row.occlusion)?.image}` : row.front;
          map.set(frontKey(text, row.cloze_ord), row.id);
        }
        fronts.set(deckId, map);
      }
      return map;
    };

    for (const [index, card] of cards.entries()) {
      const { deck, created } = getOrCreateDeck(userId, card.deck ?? defaultDeck!);
      if (created) result.decksCreated.push(deck.name);
      const existing = frontsFor(deck.id);
      const occlusion: Occlusion | null = card.occlusion
        ? {
            image: card.occlusion.image,
            hideAll: card.occlusion.hideAll ?? true,
            shapes: card.occlusion.regions.map(
              (region, i): OcclusionShape => ({
                ord: region.group ?? i + 1,
                shape: region.shape ?? 'rect',
                ...(region.shape === 'polygon'
                  ? { points: region.points }
                  : { left: region.left, top: region.top, width: region.width, height: region.height }),
                ...(region.label ? { label: region.label } : {}),
              })
            ),
          }
        : null;
      const kind: CardKind = occlusion ? 'occlusion' : isCloze(card.front) ? 'cloze' : 'basic';
      const ords = occlusion ? occlusionOrdinals(occlusion) : kind === 'cloze' ? clozeOrdinals(card.front) : [null];
      const noteId = kind === 'basic' ? null : genId();
      const keyText = occlusion ? `${card.front}|occlusion:${occlusion.image}` : card.front;
      const part =
        document && card.documentPart !== undefined
          ? (partRow.get(document.id, card.documentPart) as { label: string; text: string } | undefined)
          : undefined;
      const source = card.source ?? (document ? [document.title, part?.label].filter(Boolean).join(', ') : '');
      const plain = kind === 'cloze' ? clozePlain(card.front) : card.front;
      const issues =
        kind === 'occlusion'
          ? occlusion!.shapes.some((shape) => !shape.label)
            ? ['Some regions have no label: add the name of each structure so answers can be checked.']
            : []
          : kind === 'cloze'
            ? [...checkClozeQuality(card.front), ...indexFor(deck.name).check(plain, plain)]
            : [...checkCardQuality({ front: card.front, back: card.back ?? '' }), ...indexFor(deck.name).check(card.front, card.back ?? '')];
      if (document && card.excerpt && part && !containsLoosely(part.text, card.excerpt)) {
        issues.push(`The excerpt was not found in ${part.label} of "${document.title}"; quote the source text exactly.`);
      }
      if (document && !card.excerpt) issues.push('Add the exact excerpt of the source this card comes from.');

      let firstId: string | null = null;
      for (const ord of ords) {
        const key = frontKey(keyText, ord);
        const duplicateOf = existing.get(key);
        if (duplicateOf && !allowDuplicates) {
          result.skipped.push({ index, front: card.front, reason: 'duplicate front in deck', existingCardId: duplicateOf });
          continue;
        }
        // Stagger creation times by a millisecond so new cards keep their input order.
        const createdAt = new Date(Date.now() + index * 50 + (ord ?? 0)).toISOString();
        const id = genId();
        insert.run(
          id,
          userId,
          deck.id,
          card.front,
          card.back ?? '',
          card.explanation ?? '',
          source,
          card.excerpt ?? '',
          JSON.stringify(normalizeTags(card.tags)),
          createdAt,
          status,
          document?.id ?? null,
          card.documentPart ?? null,
          kind,
          ord,
          noteId,
          occlusion ? JSON.stringify(occlusion) : null,
          createdAt,
          createdAt
        );
        existing.set(key, id);
        firstId ??= id;
        result.created.push({ id, deck: deck.name, front: ord === null ? card.front : questionOf({ front: card.front, kind, cloze_ord: ord }) });
      }
      if (firstId && kind !== 'occlusion') indexFor(deck.name).add({ id: firstId, front: plain, back: kind === 'cloze' ? plain : card.back ?? '' });
      if (issues.length > 0 && firstId) result.warnings.push({ index, cardId: dryRun ? null : firstId, front: card.front, issues });
    }
    if (dryRun) throw new DryRunRollback();
  });

  try {
    write();
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    result.created = result.created.map((card) => ({ ...card, id: '' }));
  }
  return result;
}

export type EditSource = 'agent' | 'web' | 'api' | 'revert';

/** The editable content of a card, as stored in revisions. */
interface CardContent {
  front: string;
  back: string;
  explanation: string;
  source: string;
  excerpt: string;
  tags: string[];
  deck: string;
  /** Occlusion cards only: the image and its regions. */
  occlusion?: Occlusion;
}

function contentOf(row: CardRow): CardContent {
  const occlusion = row.kind === 'occlusion' ? parseOcclusion(row.occlusion) : null;
  return {
    front: row.front,
    back: row.back,
    explanation: row.explanation,
    source: row.source,
    excerpt: row.excerpt ?? '',
    tags: parseTags(row.tags),
    deck: row.deck_name,
    ...(occlusion ? { occlusion } : {}),
  };
}

/** New regions for an occlusion card: existing numbers are kept, new regions get the next free one. */
function editedOcclusion(userId: string, current: Occlusion, input: z.infer<typeof CardPatchSchema>['occlusion'] & object): Occlusion {
  for (const region of input.regions) {
    const box = region.left !== undefined && region.top !== undefined && region.width !== undefined && region.height !== undefined;
    if (region.shape === 'polygon' ? !region.points : !box) {
      throw badRequest('Every region needs left, top, width and height (0–1), or points for a polygon');
    }
  }
  let next = Math.max(0, ...current.shapes.map((shape) => shape.ord), ...input.regions.map((region) => region.group ?? 0));
  const shapes = input.regions.map(
    (region): OcclusionShape => ({
      ord: region.group ?? ++next,
      shape: region.shape ?? 'rect',
      ...(region.shape === 'polygon'
        ? { points: region.points }
        : { left: region.left, top: region.top, width: region.width, height: region.height }),
      ...(region.label ? { label: region.label } : {}),
    })
  );
  // Text labels drawn on the image in Anki are not editable here; keep them.
  const texts = current.shapes.filter((shape) => shape.shape === 'text');
  return {
    image: input.image ? resolveMediaRef(userId, input.image, 0) : current.image,
    hideAll: input.hideAll ?? current.hideAll,
    shapes: [...shapes, ...texts],
  };
}

/** Occlusion content as a patch (to revert a revision). */
function occlusionPatch(occlusion: Occlusion) {
  return {
    image: occlusion.image,
    hideAll: occlusion.hideAll,
    regions: occlusion.shapes
      .filter((shape) => shape.shape !== 'text' && shape.ord > 0)
      .map(({ ord, shape, label, left, top, width, height, points }) => ({
        group: ord,
        shape: shape as 'rect' | 'ellipse' | 'polygon',
        ...(label ? { label } : {}),
        ...(shape === 'polygon' ? { points } : { left, top, width, height }),
      })),
  };
}

/**
 * Edit a card. Content changes are recorded as a revision (who changed what and
 * why), so no edit — by an agent or anyone else — is ever silent or permanent.
 */
export function updateCard(userId: string, id: string, patch: unknown, editSource: EditSource = 'api', reason?: string): Card {
  const parsed = CardPatchSchema.safeParse(patch);
  if (!parsed.success) throw badRequest('Invalid card update', parsed.error.issues);
  const row = getCardRow(userId, id);
  const data = parsed.data;
  const db = getDb();

  db.transaction(() => {
    const deck = data.deck ? getOrCreateDeck(userId, data.deck).deck : { id: row.deck_id, name: row.deck_name };
    const before = contentOf(row);
    const after: CardContent = {
      front: data.front ?? row.front,
      back: data.back ?? row.back,
      explanation: data.explanation ?? row.explanation,
      source: data.source ?? row.source,
      excerpt: data.excerpt ?? row.excerpt ?? '',
      tags: data.tags ? normalizeTags(data.tags) : before.tags,
      deck: deck.name,
    };
    if (row.kind !== 'occlusion' && !after.front) throw badRequest('The question cannot be empty');
    if (row.kind === 'basic' && !after.back && !isCloze(after.front)) throw badRequest('The answer cannot be empty');
    if (before.occlusion) after.occlusion = data.occlusion ? editedOcclusion(userId, before.occlusion, data.occlusion) : before.occlusion;
    else if (data.occlusion) throw badRequest('Only image occlusion cards have regions');
    const now = nowIso();
    db.prepare(
      `UPDATE cards SET front = ?, back = ?, explanation = ?, source = ?, excerpt = ?, tags = ?, deck_id = ?, suspended = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`
    ).run(
      after.front,
      after.back,
      after.explanation,
      after.source,
      after.excerpt,
      JSON.stringify(after.tags),
      deck.id,
      data.suspended === undefined ? row.suspended : data.suspended ? 1 : 0,
      now,
      id,
      userId
    );
    if (row.kind === 'occlusion') syncOcclusionNote(userId, id, after, deck.id, now, before.occlusion ? occlusionOrdinals(before.occlusion) : []);
    else if (row.kind === 'cloze' || isCloze(after.front)) syncClozeNote(userId, id, after, deck.id, now);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      db.prepare(
        `INSERT INTO card_revisions (id, user_id, card_id, changed_at, source, reason, before, after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(genId(), userId, id, now, editSource, reason?.trim() || null, JSON.stringify(before), JSON.stringify(after));
    }
  })();
  return getCard(userId, id);
}

/**
 * Keep every card of an image in step after an edit: the heading, notes, tags and
 * regions are shared; a new region number gets its own card and one that
 * disappears is suspended (never deleted, so its history is kept).
 */
function syncOcclusionNote(userId: string, cardId: string, content: CardContent, deckId: string, now: string, previousOrds: number[]): void {
  const db = getDb();
  const occlusion = content.occlusion!;
  const ords = occlusionOrdinals(occlusion);
  if (ords.length === 0) throw badRequest('An image occlusion needs at least one region');
  const card = db.prepare(`SELECT * FROM cards WHERE id = ?`).get(cardId) as CardRow;
  let noteId = card.note_id;
  if (!noteId) {
    noteId = genId();
    db.prepare(`UPDATE cards SET note_id = ? WHERE id = ?`).run(noteId, cardId);
  }
  const json = JSON.stringify(occlusion);
  db.prepare(
    `UPDATE cards SET front = @front, back = @back, explanation = @explanation, source = @source, excerpt = @excerpt, tags = @tags,
       deck_id = @deckId, occlusion = @json, updated_at = @now WHERE note_id = @noteId AND user_id = @userId`
  ).run({ ...content, tags: JSON.stringify(content.tags), deckId, json, now, noteId, userId });
  const siblings = db.prepare(`SELECT id, cloze_ord, suspended FROM cards WHERE note_id = ? AND user_id = ?`).all(noteId, userId) as Array<{
    id: string;
    cloze_ord: number | null;
    suspended: number;
  }>;
  for (const sibling of siblings) {
    const ord = sibling.cloze_ord ?? -1;
    if (!ords.includes(ord) && !sibling.suspended) {
      db.prepare(`UPDATE cards SET suspended = 1, updated_at = ? WHERE id = ?`).run(now, sibling.id);
    } else if (ords.includes(ord) && !previousOrds.includes(ord) && sibling.suspended) {
      // A region removed earlier is back (e.g. the edit was reverted): its card returns with its history.
      db.prepare(`UPDATE cards SET suspended = 0, updated_at = ? WHERE id = ?`).run(now, sibling.id);
    }
  }
  for (const ord of ords) {
    if (siblings.some((sibling) => sibling.cloze_ord === ord)) continue;
    db.prepare(
      `INSERT INTO cards (id, user_id, deck_id, front, back, explanation, source, excerpt, tags, state, due_at, status, document_id, document_part,
         kind, cloze_ord, note_id, occlusion, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, 'occlusion', ?, ?, ?, ?, ?)`
    ).run(
      genId(),
      userId,
      deckId,
      content.front,
      content.back,
      content.explanation,
      content.source,
      content.excerpt,
      JSON.stringify(content.tags),
      now,
      card.status,
      card.document_id,
      card.document_part,
      ord,
      noteId,
      json,
      now,
      now
    );
  }
}

/**
 * Keep every card of a cloze note in step after an edit: shared content goes to
 * the siblings, a new {{cN::…}} gets its own card, and a removed one is
 * suspended (never deleted, so its history is kept). A basic card edited into
 * cloze text becomes a cloze note.
 */
function syncClozeNote(userId: string, cardId: string, content: CardContent, deckId: string, now: string): void {
  const db = getDb();
  const card = db.prepare(`SELECT * FROM cards WHERE id = ?`).get(cardId) as CardRow;
  const ords = clozeOrdinals(content.front);
  if (ords.length === 0) {
    if (card.kind === 'cloze') db.prepare(`UPDATE cards SET kind = 'basic', cloze_ord = NULL WHERE id = ?`).run(cardId);
    return;
  }
  let noteId = card.note_id;
  if (card.kind !== 'cloze' || !noteId) {
    noteId = noteId ?? genId();
    db.prepare(`UPDATE cards SET kind = 'cloze', cloze_ord = ?, note_id = ? WHERE id = ?`).run(ords.includes(card.cloze_ord ?? -1) ? card.cloze_ord : ords[0], noteId, cardId);
  }
  db.prepare(
    `UPDATE cards SET front = @front, back = @back, explanation = @explanation, source = @source, excerpt = @excerpt, tags = @tags,
       deck_id = @deckId, updated_at = @now WHERE note_id = @noteId AND user_id = @userId AND id != @cardId`
  ).run({ ...content, tags: JSON.stringify(content.tags), deckId, now, noteId, userId, cardId });
  const siblings = db.prepare(`SELECT id, cloze_ord, suspended FROM cards WHERE note_id = ? AND user_id = ?`).all(noteId, userId) as Array<{
    id: string;
    cloze_ord: number | null;
    suspended: number;
  }>;
  for (const sibling of siblings) {
    if (sibling.cloze_ord !== null && !ords.includes(sibling.cloze_ord) && !sibling.suspended) {
      db.prepare(`UPDATE cards SET suspended = 1, updated_at = ? WHERE id = ?`).run(now, sibling.id);
    }
  }
  const template = db.prepare(`SELECT * FROM cards WHERE id = ?`).get(cardId) as CardRow;
  for (const ord of ords) {
    if (siblings.some((sibling) => sibling.cloze_ord === ord)) continue;
    db.prepare(
      `INSERT INTO cards (id, user_id, deck_id, front, back, explanation, source, excerpt, tags, state, due_at, status, document_id, document_part,
         kind, cloze_ord, note_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, 'cloze', ?, ?, ?, ?)`
    ).run(
      genId(),
      userId,
      deckId,
      content.front,
      content.back,
      content.explanation,
      content.source,
      content.excerpt,
      JSON.stringify(content.tags),
      now,
      template.status,
      template.document_id,
      template.document_part,
      ord,
      noteId,
      now,
      now
    );
  }
}

export interface CardRevision {
  id: string;
  changedAt: string;
  source: EditSource;
  reason: string | null;
  /** Only the fields that changed. */
  changes: Array<{ field: keyof CardContent; before: unknown; after: unknown }>;
}

export function listRevisions(userId: string, cardId: string): CardRevision[] {
  getCardRow(userId, cardId);
  const rows = getDb()
    .prepare(`SELECT * FROM card_revisions WHERE user_id = ? AND card_id = ? ORDER BY changed_at DESC, rowid DESC`)
    .all(userId, cardId) as Array<{ id: string; changed_at: string; source: EditSource; reason: string | null; before: string; after: string }>;
  return rows.map((row) => {
    const before = JSON.parse(row.before) as CardContent;
    const after = JSON.parse(row.after) as CardContent;
    const changes = (Object.keys(after) as Array<keyof CardContent>)
      .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
      .map((field) => ({ field, before: before[field], after: after[field] }));
    return { id: row.id, changedAt: row.changed_at, source: row.source, reason: row.reason, changes };
  });
}

/** Put a card's content back to how it was before a revision (recorded as a new revision). */
export function revertRevision(userId: string, revisionId: string): Card {
  const row = getDb()
    .prepare(`SELECT card_id, before FROM card_revisions WHERE user_id = ? AND id = ?`)
    .get(userId, revisionId) as { card_id: string; before: string } | undefined;
  if (!row) throw notFound('Revision', revisionId);
  const { occlusion, ...before } = JSON.parse(row.before) as CardContent;
  return updateCard(userId, row.card_id, { ...before, ...(occlusion ? { occlusion: occlusionPatch(occlusion) } : {}) }, 'revert', `Reverted revision ${revisionId}`);
}

export function deleteCards(userId: string, ids: string[]): { deleted: string[]; notFound: string[] } {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) throw badRequest('Provide between 1 and 500 card ids');
  const db = getDb();
  const remove = db.prepare(`DELETE FROM cards WHERE id = ? AND user_id = ?`);
  const result = { deleted: [] as string[], notFound: [] as string[] };
  db.transaction(() => {
    for (const id of ids) (remove.run(id, userId).changes > 0 ? result.deleted : result.notFound).push(id);
  })();
  return result;
}

/** SQL fragment matching a tag exactly or as a "parent::child" prefix. */
export function tagFilterSql(param: string): string {
  return `EXISTS (SELECT 1 FROM json_each(c.tags) t WHERE t.value = ${param} COLLATE NOCASE OR t.value LIKE ${param} || '::%')`;
}

export function searchCards(userId: string, input: unknown, now = new Date()): { total: number; cards: Card[] } {
  const parsed = SearchCardsSchema.safeParse(input);
  if (!parsed.success) throw badRequest('Invalid search', parsed.error.issues);
  const { query, deck, tag, documentId, state, limit = 50, offset = 0 } = parsed.data;

  const where = ['c.user_id = @userId', state === 'draft' ? `c.status = 'draft'` : `c.status = 'active'`];
  const params: Record<string, unknown> = { userId, now: now.toISOString() };
  if (deck) {
    const scope = deckScopeSql(userId, deck);
    where.push(scope.sql);
    Object.assign(params, scope.params);
  }
  if (documentId) {
    where.push('c.document_id = @documentId');
    params.documentId = documentId;
  }
  if (tag) {
    where.push(tagFilterSql('@tag'));
    params.tag = tag;
  }
  if (query) {
    where.push(
      `(c.front LIKE @q ESCAPE '\\' OR c.back LIKE @q ESCAPE '\\' OR c.explanation LIKE @q ESCAPE '\\' OR c.tags LIKE @q ESCAPE '\\')`
    );
    params.q = `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  }
  switch (state) {
    case 'new':
    case 'review':
      where.push(`c.state = '${state}' AND c.suspended = 0`);
      break;
    case 'learning':
      where.push(`c.state IN ('learning', 'relearning') AND c.suspended = 0`);
      break;
    case 'suspended':
      where.push('c.suspended = 1');
      break;
    case 'due':
      where.push(`c.state != 'new' AND c.suspended = 0 AND c.due_at <= @now`);
      break;
    case 'leech':
      where.push('c.lapses >= 4');
      break;
  }

  const db = getDb();
  const whereSql = where.join(' AND ');
  const { total } = db
    .prepare(`SELECT COUNT(*) AS total FROM cards c WHERE ${whereSql}`)
    .get(params) as { total: number };
  const order =
    state === 'leech'
      ? 'c.lapses DESC, c.stability ASC'
      : state === 'due'
        ? 'c.due_at ASC'
        : state === 'draft'
          ? 'c.created_at ASC'
          : 'c.created_at DESC';
  const rows = db
    .prepare(`${CARD_SELECT} WHERE ${whereSql} ORDER BY ${order} LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit, offset }) as CardRow[];

  const settings = getSettings(userId);
  return { total, cards: rows.map((row) => toCard(row, settings, now)) };
}

/**
 * Approve draft cards so they enter the study queue: by ids, by source
 * document, or every draft in a deck (and its subdecks).
 */
export function approveCards(userId: string, input: unknown): { approved: number } {
  const parsed = ApproveCardsSchema.safeParse(input);
  if (!parsed.success) throw badRequest('Invalid approval', parsed.error.issues);
  const { ids, documentId, deck } = parsed.data;
  const where = [`c.user_id = @userId`, `c.status = 'draft'`];
  const params: Record<string, unknown> = { userId, now: nowIso() };
  if (ids) {
    where.push(`c.id IN (SELECT value FROM json_each(@ids))`);
    params.ids = JSON.stringify(ids);
  }
  if (documentId) {
    where.push('c.document_id = @documentId');
    params.documentId = documentId;
  }
  if (deck) {
    const scope = deckScopeSql(userId, deck);
    where.push(scope.sql);
    Object.assign(params, scope.params);
  }
  const result = getDb()
    .prepare(
      `UPDATE cards SET status = 'active', due_at = @now, updated_at = @now
       WHERE id IN (SELECT c.id FROM cards c WHERE ${where.join(' AND ')})`
    )
    .run(params);
  return { approved: result.changes };
}
