import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { addCards, getCard, listRevisions, searchCards } from '@/lib/core/cards';
import { bulkUpdateCards, listTags, renameTag } from '@/lib/core/bulk';
import { updateDeck } from '@/lib/core/decks';
import { getReviewHistory } from '@/lib/core/history';
import { planExam } from '@/lib/core/planning';
import { gradeCard, nextCard } from '@/lib/core/study';
import { getLocalUser } from '@/lib/core/users';
import { createMcpServer } from '@/lib/mcp/server';
import { createTestUser, DAY, MINUTE, useFreshDatabase } from './helpers';

const DATA = path.join(__dirname, 'data');
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf00000301010018dd8db00000000049454e44ae426082',
  'hex'
);

beforeEach(() => {
  useFreshDatabase();
});

function seed(userId: string, n = 4, deck = 'Farmaco') {
  return addCards(userId, {
    deck,
    cards: Array.from({ length: n }, (_, i) => ({ front: `Pregunta ${i + 1}`, back: `Respuesta ${i + 1}`, tags: ['farmaco::antidotos'] })),
  }).created.map((c) => c.id);
}

describe('custom study sessions', () => {
  it('drills exactly the chosen cards once, in order, ignoring due dates and limits', async () => {
    const { user } = await createTestUser();
    const ids = seed(user.id, 5);
    const t0 = new Date();
    const first = nextCard(user.id, { cardIds: [ids[3], ids[1]] }, t0);
    expect(first.card?.id).toBe(ids[3]);
    expect(first.remaining.new).toBe(2);
    const since = first.session!.since;
    gradeCard(user.id, ids[3], { rating: 'good' }, 'agent', new Date(t0.getTime() + 1000));
    const second = nextCard(user.id, { cardIds: [ids[3], ids[1]], since }, new Date(t0.getTime() + 2000));
    expect(second.card?.id).toBe(ids[1]);
    gradeCard(user.id, ids[1], { rating: 'again' }, 'agent', new Date(t0.getTime() + 3000));
    const done = nextCard(user.id, { cardIds: [ids[3], ids[1]], since }, new Date(t0.getTime() + 4000));
    expect(done.card).toBeNull();
    expect(done.message).toMatch(/answered/);
  });

  it('asks again the cards failed recently (mistakes mode)', async () => {
    const { user } = await createTestUser();
    const ids = seed(user.id, 3);
    const t0 = new Date(Date.now() - 2 * 60 * MINUTE);
    gradeCard(user.id, ids[0], { rating: 'again' }, 'agent', t0);
    gradeCard(user.id, ids[1], { rating: 'good' }, 'agent', t0);
    gradeCard(user.id, ids[2], { rating: 'again' }, 'agent', new Date(t0.getTime() - 3 * DAY));
    const now = new Date();
    const first = nextCard(user.id, { mode: 'mistakes' }, now);
    expect(first.card?.id).toBe(ids[0]);
    expect(first.remaining.review + first.remaining.learning + first.remaining.new).toBe(1);
    expect(nextCard(user.id, { mode: 'mistakes', days: 7 }, now).remaining.review).toBe(2);
    gradeCard(user.id, ids[0], { rating: 'good', mode: 'mistakes' }, 'agent', new Date(now.getTime() + 1000));
    expect(nextCard(user.id, { mode: 'mistakes', since: first.session!.since }, new Date(now.getTime() + 2000)).card).toBeNull();
    const { user: other } = await createTestUser();
    expect(nextCard(other.id, { mode: 'mistakes' }).message).toMatch(/No cards failed/);
  });
});

describe('bulk operations and tags', () => {
  it('previews, then suspends, moves, retags, resets and reschedules many cards', async () => {
    const { user } = await createTestUser();
    const ids = seed(user.id, 4);
    gradeCard(user.id, ids[0], { rating: 'good' }, 'agent');

    const preview = bulkUpdateCards(user.id, { filter: { deck: 'Farmaco' }, suspended: true, dryRun: true });
    expect(preview).toMatchObject({ matched: 4, changed: 0, dryRun: true });
    expect(getCard(user.id, ids[0]).suspended).toBe(false);

    const moved = bulkUpdateCards(user.id, { cardIds: [ids[0], ids[1], 'missing'], deck: 'Farmaco::Antídotos', addTags: ['alto-rendimiento'], removeTags: ['farmaco::antidotos'], reason: 'Reorganizar' }, 'agent');
    expect(moved).toMatchObject({ matched: 2, changed: 2, notFound: ['missing'] });
    expect(getCard(user.id, ids[0])).toMatchObject({ deck: { name: 'Farmaco::Antídotos' }, tags: ['alto-rendimiento'] });
    expect(listRevisions(user.id, ids[0])[0].reason).toBe('Reorganizar');

    const resched = bulkUpdateCards(user.id, { cardIds: [ids[0], ids[2]], dueInDays: 5 });
    expect(resched.changed).toBe(1);
    expect(resched.skipped).toEqual([{ id: ids[2], reason: expect.stringMatching(/never studied/) }]);
    expect(new Date(getCard(user.id, ids[0]).dueAt).getTime()).toBeGreaterThan(Date.now() + 4 * DAY);

    bulkUpdateCards(user.id, { cardIds: [ids[0]], reset: true });
    expect(getCard(user.id, ids[0])).toMatchObject({ state: 'new', reps: 0 });

    expect(bulkUpdateCards(user.id, { filter: { tag: 'farmaco' }, suspended: true }).changed).toBe(2);
    expect(searchCards(user.id, { state: 'suspended' }).total).toBe(2);
    expect(() => bulkUpdateCards(user.id, { filter: { deck: 'Farmaco' } })).toThrow(/Nothing to change/);
    expect(() => bulkUpdateCards(user.id, { suspended: true })).toThrow(/card_ids or a filter/);
  });

  it('lists tags with counts and renames a tag with its subtags', async () => {
    const { user } = await createTestUser();
    addCards(user.id, {
      deck: 'Med',
      cards: [
        { front: 'A', back: '1', tags: ['cardio', 'cardio::arritmias'] },
        { front: 'B', back: '2', tags: ['cardo'] },
      ],
    });
    expect(listTags(user.id).map((t) => [t.tag, t.cards])).toEqual([
      ['cardio', 1],
      ['cardio::arritmias', 1],
      ['cardo', 1],
    ]);
    expect(renameTag(user.id, 'cardo', 'cardio').changed).toBe(1);
    expect(renameTag(user.id, 'cardio', 'cardiología').changed).toBe(2);
    expect(listTags(user.id).map((t) => [t.tag, t.cards])).toEqual([
      ['cardiología', 2],
      ['cardiología::arritmias', 1],
    ]);
  });
});

describe('history and exam planning', () => {
  it('summarises what was studied, the accuracy and the cards failed', async () => {
    const { user } = await createTestUser();
    const ids = seed(user.id, 3);
    seed(user.id, 1, 'Anatomía');
    const now = new Date();
    gradeCard(user.id, ids[0], { rating: 'again', answer: 'Flumazenil', durationMs: 20_000 }, 'agent', new Date(now.getTime() - 5 * MINUTE));
    gradeCard(user.id, ids[0], { rating: 'good', durationMs: 10_000 }, 'agent', new Date(now.getTime() - 2 * MINUTE));
    gradeCard(user.id, ids[1], { rating: 'easy', durationMs: 5_000 }, 'agent', new Date(now.getTime() - MINUTE));
    gradeCard(user.id, ids[2], { rating: 'good' }, 'agent', new Date(now.getTime() - 3 * DAY));

    const today = getReviewHistory(user.id, {}, now);
    expect(today.summary).toMatchObject({ reviews: 3, cards: 2, accuracy: 0.67, ratings: { again: 1, hard: 0, good: 1, easy: 1 } });
    expect(today.failedCards).toEqual([{ id: ids[0], deck: 'Farmaco', question: 'Pregunta 1', failures: 1, lastAnswer: 'Flumazenil' }]);
    expect(today.reviews[0].cardId).toBe(ids[1]);
    expect(getReviewHistory(user.id, { period: 'week' }, now).summary.reviews).toBe(4);
    expect(getReviewHistory(user.id, { cardId: ids[0] }, now).summary.reviews).toBe(2);
    expect(getReviewHistory(user.id, { period: 'week', rating: 'again', limit: 0 }, now)).toMatchObject({ summary: { reviews: 1 }, reviews: [] });
    expect(getReviewHistory(user.id, { deck: 'Anatomía' }, now).summary.reviews).toBe(0);
    const day = new Date(now.getTime() - 3 * DAY).toISOString().slice(0, 10);
    expect(getReviewHistory(user.id, { from: day, limit: 0 }, now).summary.reviews).toBeGreaterThanOrEqual(3);
    expect(() => getReviewHistory(user.id, { from: 'ayer' }, now)).toThrow(/YYYY-MM-DD/);
  });

  it('plans the new cards per day needed before an exam', async () => {
    const { user } = await createTestUser();
    const ids = seed(user.id, 60);
    gradeCard(user.id, ids[0], { rating: 'good' }, 'agent');
    const exam = new Date(Date.now() + 12 * DAY).toISOString().slice(0, 10);
    expect(() => planExam(user.id, { deck: 'Farmaco' })).toThrow(/no exam date/);
    updateDeck(user.id, 'Farmaco', { examDate: exam });
    const plan = planExam(user.id, { deck: 'Farmaco' });
    expect(plan.cards).toMatchObject({ total: 60, unseen: 59, seen: 1 });
    expect(plan.plan.reviewOnlyDays).toBe(3);
    expect(plan.plan.newCardsPerDay).toBe(Math.ceil(59 / plan.plan.learnDays));
    expect(plan.predictedRecallNow).toBeGreaterThan(0);
    expect(plan.predictedRecallNow).toBeLessThan(0.1);
    const tight = planExam(user.id, { deck: 'Farmaco', examDate: new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10), reviewDays: 0 });
    expect(tight.advice.join(' ')).toMatch(/raise it to at least/);
  });
});

describe('MCP tools for agents', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env.RECALLFORGE_READ_ONLY = saved.RECALLFORGE_READ_ONLY;
    process.env.RECALLFORGE_DISABLED_TOOLS = saved.RECALLFORGE_DISABLED_TOOLS;
    if (saved.RECALLFORGE_READ_ONLY === undefined) delete process.env.RECALLFORGE_READ_ONLY;
    if (saved.RECALLFORGE_DISABLED_TOOLS === undefined) delete process.env.RECALLFORGE_DISABLED_TOOLS;
  });

  async function connect() {
    const user = getLocalUser();
    const server = createMcpServer(user);
    const client = new Client({ name: 'agent', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      const text = result.content[0].text ?? '';
      return { isError: Boolean(result.isError), text, data: result.isError ? null : JSON.parse(text) };
    };
    return { client, user, call };
  }

  it('adds documents and images from files on this computer', async () => {
    const { call } = await connect();
    const doc = await call('add_document', { file_path: path.join(DATA, 'figs.pdf'), deck: 'Histo' });
    expect(doc.isError).toBe(false);
    expect(doc.data.document).toMatchObject({ title: expect.any(String), parts: expect.any(Number) });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-img-'));
    fs.writeFileSync(path.join(dir, 'plexo.png'), PNG);
    const image = await call('add_image', { file_path: path.join(dir, 'plexo.png') });
    expect(image.data.media.markdown).toMatch(/^!\[.*\]\(media:/);
    expect((await call('add_image', { file_path: path.join(dir, 'nope.png') })).text).toMatch(/File not found/);
    expect((await call('add_image', {})).text).toMatch(/file_path, or content_base64/);
  });

  it('runs a custom session, edits occlusion regions and plans through the tools', async () => {
    const { call } = await connect();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-img-'));
    fs.writeFileSync(path.join(dir, 'x.png'), PNG);
    const image = (await call('add_image', { file_path: path.join(dir, 'x.png') })).data.media;
    const added = await call('add_cards', {
      deck: 'Anatomía',
      cards: [
        { front: 'Q1', back: 'A1' },
        { front: 'Q2', back: 'A2' },
        { front: 'Plexo', occlusion: { image: image.markdown, regions: [{ label: 'Axilar', left: 0.1, top: 0.1, width: 0.2, height: 0.1 }] } },
      ],
    });
    const [q1, q2, occ] = added.data.created.map((c: { id: string }) => c.id);

    const first = await call('get_next_card', { card_ids: [q2, q1] });
    expect(first.data.card.id).toBe(q2);
    const graded = await call('grade_card', { card_id: q2, rating: 'good', card_ids: [q2, q1], since: first.data.session.since });
    expect(graded.data.next.card.id).toBe(q1);

    const edited = await call('update_card', {
      card_id: occ,
      occlusion: { regions: [{ group: 1, label: 'Nervio axilar', left: 0.1, top: 0.1, width: 0.2, height: 0.1 }, { label: 'Radial', left: 0.5, top: 0.5, width: 0.2, height: 0.1 }] },
      reason: 'Añadir el radial',
    });
    expect(edited.data.card.back).toBe('Nervio axilar');
    expect((await call('search_cards', { deck: 'Anatomía', query: 'Plexo' })).data.total).toBe(2);

    const bulk = await call('bulk_update_cards', { filter: { deck: 'Anatomía' }, add_tags: ['parcial-1'], dry_run: true });
    expect(bulk.data).toMatchObject({ matched: 4, dryRun: true });
    expect((await call('rename_tag', { from: 'x', to: 'y' })).data.changed).toBe(0);
    expect((await call('list_tags')).data.tags).toEqual([]);
    expect((await call('get_review_history', { period: 'today' })).data.summary.reviews).toBe(1);
    expect((await call('plan_exam', { deck: 'Anatomía', exam_date: new Date(Date.now() + 20 * DAY).toISOString().slice(0, 10) })).data.cards.total).toBe(4);
  });

  it('offers completions for prompt arguments', async () => {
    const { client, user } = await connect();
    seed(user.id, 1, 'Medicina::Farmacología');
    const result = await client.complete({ ref: { type: 'ref/prompt', name: 'study' }, argument: { name: 'deck', value: 'farma' } });
    expect(result.completion.values).toEqual(['Medicina::Farmacología']);
    const modes = await client.complete({ ref: { type: 'ref/prompt', name: 'study' }, argument: { name: 'mode', value: 'mis' } });
    expect(modes.completion.values).toEqual(['mistakes']);
  });

  it('can run read-only or without chosen tools', async () => {
    process.env.RECALLFORGE_READ_ONLY = '1';
    let names = (await (await connect()).client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('search_cards');
    expect(names).not.toContain('add_cards');
    expect(names).not.toContain('grade_card');
    delete process.env.RECALLFORGE_READ_ONLY;
    process.env.RECALLFORGE_DISABLED_TOOLS = 'delete_*, import_data';
    names = (await (await connect()).client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => n.startsWith('delete_') || n === 'import_data')).toEqual([]);
    expect(names).toContain('add_cards');
  });
});
