'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { api, formatDue } from '@/lib/api/client';
import type { CardRevision } from '@/lib/core/cards';
import type { Card as StudyCard, DeckSummary } from '@/lib/core/types';
import { CardSource } from './card-source';
import { OcclusionEditor } from './occlusion-editor';
import { OcclusionImage, RichText } from './rich-text';

const PAGE = 50;
const STATE_LABEL: Record<string, string> = { new: 'nueva', learning: 'aprendiendo', relearning: 'reaprendiendo', review: 'repaso' };

interface CardDraft {
  front: string;
  back: string;
  explanation: string;
  source: string;
  tags: string;
}

const EMPTY_DRAFT: CardDraft = { front: '', back: '', explanation: '', source: '', tags: '' };

function toDraft(card: StudyCard): CardDraft {
  return {
    front: card.cloze?.text ?? card.front,
    back: card.cloze ? card.cloze.extra : card.back,
    explanation: card.explanation,
    source: card.source,
    tags: card.tags.join(', '),
  };
}

function draftBody(draft: CardDraft) {
  return {
    front: draft.front,
    back: draft.back,
    explanation: draft.explanation,
    source: draft.source,
    tags: draft.tags
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
  };
}

export function DeckView({ deckId, initialState = '' }: { deckId: string; initialState?: string }) {
  const router = useRouter();
  const [deck, setDeck] = useState<DeckSummary | null>(null);
  const [cards, setCards] = useState<StudyCard[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [state, setState] = useState(initialState);
  const [history, setHistory] = useState<string | null>(null);
  const [occlusionMode, setOcclusionMode] = useState(false);
  const [draft, setDraft] = useState<CardDraft>(EMPTY_DRAFT);
  const [editing, setEditing] = useState<{ id: string; draft: CardDraft } | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const [reloadToken, setReloadToken] = useState(0);
  const reload = () => setReloadToken((token) => token + 1);

  const fetchCards = useCallback(
    (offset: number) => {
      const params = new URLSearchParams({ deck: deckId, limit: String(PAGE), offset: String(offset) });
      if (query.trim()) params.set('query', query.trim());
      if (state) params.set('state', state);
      return api<{ total: number; cards: StudyCard[] }>(`/api/v1/cards?${params}`);
    },
    [deckId, query, state]
  );

  useEffect(() => {
    let cancelled = false;
    api<{ deck: DeckSummary }>(`/api/v1/decks/${encodeURIComponent(deckId)}`)
      .then((data) => !cancelled && setDeck(data.deck))
      .catch((err) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [deckId, reloadToken]);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchCards(0)
        .then((data) => {
          if (cancelled) return;
          setTotal(data.total);
          setCards(data.cards);
        })
        .catch((err) => !cancelled && setError(err.message));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [fetchCards, reloadToken]);

  const loadMore = () =>
    fetchCards(cards.length)
      .then((data) => {
        setTotal(data.total);
        setCards((current) => [...current, ...data.cards]);
      })
      .catch((err) => setError(err.message));

  async function run(action: () => Promise<unknown>, success?: string) {
    setError('');
    setMessage('');
    try {
      await action();
      if (success) setMessage(success);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error');
    }
  }

  const addCard = (event: React.FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const result = await api<{ created: unknown[]; skipped: Array<{ reason: string }> }>('/api/v1/cards', {
        method: 'POST',
        body: { deck: deckId, cards: [draftBody(draft)] },
      });
      if (result.skipped.length) throw new Error('Ya existe una tarjeta con esa pregunta en este mazo');
      setDraft(EMPTY_DRAFT);
      reload();
    }, 'Tarjeta añadida');
  };

  const saveEdit = () =>
    editing &&
    run(async () => {
      await api(`/api/v1/cards/${editing.id}`, { method: 'PATCH', body: draftBody(editing.draft) });
      setEditing(null);
      reload();
    }, 'Tarjeta actualizada');

  const toggleSuspend = (card: StudyCard) =>
    run(async () => {
      await api(`/api/v1/cards/${card.id}`, { method: 'PATCH', body: { suspended: !card.suspended } });
      reload();
    });

  const removeCard = (card: StudyCard) =>
    confirm('¿Eliminar esta tarjeta y su historial?') &&
    run(async () => {
      await api(`/api/v1/cards/${card.id}`, { method: 'DELETE' });
      reload();
    });

  const renameDeck = () => {
    const name = prompt('Nuevo nombre o ruta (usa :: para moverlo dentro de otra materia)', deck?.name);
    if (!name?.trim()) return;
    void run(async () => {
      await api(`/api/v1/decks/${encodeURIComponent(deckId)}`, { method: 'PATCH', body: { name } });
      reload();
    });
  };

  const removeDeck = () =>
    confirm(`¿Eliminar "${deck?.name}", sus submaterias y sus ${deck?.totals.total ?? 0} tarjetas? No se puede deshacer.`) &&
    run(async () => {
      await api(`/api/v1/decks/${encodeURIComponent(deckId)}`, { method: 'DELETE' });
      router.push('/');
    });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href="/" className="text-xs text-muted-foreground hover:underline">
            ← Mazos
          </Link>
          <h1 className="text-2xl font-bold">{deck?.name ?? '…'}</h1>
          {deck && (
            <p className="text-sm text-muted-foreground">
              {deck.totals.total} tarjetas · {deck.totals.new} nuevas · {deck.totals.due} pendientes hoy
              {deck.totals.suspended > 0 && ` · ${deck.totals.suspended} suspendidas`}
              {deck.totals.drafts > 0 && (
                <>
                  {' '}·{' '}
                  <Link href={`/drafts?deck=${encodeURIComponent(deckId)}`} className="text-amber-600 hover:underline">
                    {deck.totals.drafts} por revisar
                  </Link>
                </>
              )}
            </p>
          )}
        </div>
        <div className="flex gap-2">
          <Button asChild>
            <Link href={`/review?deck=${encodeURIComponent(deckId)}`}>Repasar</Link>
          </Button>
          <Button variant="outline" onClick={renameDeck}>
            Renombrar
          </Button>
          <Button variant="ghost" className="text-destructive" onClick={() => void removeDeck()}>
            Eliminar
          </Button>
        </div>
      </div>

      {deck && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3 text-sm">
          <span className="text-muted-foreground">Fecha de examen</span>
          <Input
            type="date"
            className="h-8 w-44"
            defaultValue={deck.examDate ?? ''}
            key={deck.examDate ?? 'none'}
            onChange={(e) =>
              void run(async () => {
                await api(`/api/v1/decks/${encodeURIComponent(deckId)}`, {
                  method: 'PATCH',
                  body: { examDate: e.target.value || null },
                });
                reload();
              }, e.target.value ? 'Fecha de examen guardada' : 'Fecha de examen eliminada')
            }
          />
          {deck.examDate && (
            <Button asChild size="sm" variant="outline">
              <Link href={`/review?deck=${encodeURIComponent(deckId)}&mode=exam`}>Repasar para el examen</Link>
            </Button>
          )}
          <span className="text-xs text-muted-foreground">Se aplica también a sus submaterias.</span>
        </div>
      )}

      {error && <p className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
      {message && <p className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">{message}</p>}

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 pb-3">
          <CardTitle>Nueva tarjeta</CardTitle>
          <div className="flex gap-1 text-xs">
            {[
              { value: false, label: 'Pregunta o cloze' },
              { value: true, label: 'Oclusión de imagen' },
            ].map((option) => (
              <button
                key={option.label}
                className={`rounded-full border px-3 py-1 ${occlusionMode === option.value ? 'bg-primary text-primary-foreground' : 'hover:bg-accent'}`}
                onClick={() => setOcclusionMode(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </CardHeader>
        <CardContent>
          {occlusionMode ? (
            <OcclusionEditor
              deck={deckId}
              onCreated={(count) => {
                setMessage(`${count} tarjetas de oclusión creadas`);
                reload();
              }}
            />
          ) : (
            <form onSubmit={addCard} className="grid gap-3 md:grid-cols-2">
              <CardFields draft={draft} onChange={setDraft} />
              <div className="md:col-span-2">
                <Button type="submit">Añadir tarjeta</Button>
              </div>
            </form>
          )}
        </CardContent>
      </Card>

      <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <Input className="max-w-sm" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar en preguntas, respuestas y etiquetas" />
          <select
            value={state}
            onChange={(e) => setState(e.target.value)}
            className="h-9 rounded-lg border border-input bg-transparent px-3 text-sm"
          >
            <option value="">Todas</option>
            <option value="new">Nuevas</option>
            <option value="learning">Aprendiendo</option>
            <option value="review">En repaso</option>
            <option value="due">Vencidas</option>
            <option value="leech">Difíciles (4+ olvidos)</option>
            <option value="suspended">Suspendidas</option>
          </select>
          <span className="self-center text-xs text-muted-foreground">{total} resultados</span>
        </div>

        <div className="divide-y rounded-xl border bg-card">
          {cards.map((card) =>
            editing?.id === card.id && card.occlusion ? (
              <div key={card.id} className="p-4">
                <OcclusionEditor
                  deck={deckId}
                  edit={{ cardId: card.id, occlusion: card.occlusion, front: card.occlusionNote?.heading ?? '', back: card.occlusionNote?.extra ?? '', onCancel: () => setEditing(null) }}
                  onCreated={() => {
                    setEditing(null);
                    setMessage('Regiones actualizadas');
                    reload();
                  }}
                />
              </div>
            ) : editing?.id === card.id ? (
              <div key={card.id} className="grid gap-3 p-4 md:grid-cols-2">
                <CardFields draft={editing.draft} onChange={(next) => setEditing({ id: card.id, draft: next })} />
                <div className="flex gap-2 md:col-span-2">
                  <Button size="sm" onClick={() => void saveEdit()}>
                    Guardar
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                    Cancelar
                  </Button>
                </div>
              </div>
            ) : (
              <div key={card.id} className={`grid gap-2 p-4 md:grid-cols-[1fr_1fr_auto] ${card.suspended ? 'opacity-50' : ''}`}>
                <div className="text-sm font-medium">
                  <RichText text={card.revealed ?? card.front} />
                  {card.cloze && <span className="text-xs font-normal text-muted-foreground">cloze c{card.cloze.ord}</span>}
                  {card.occlusion && <OcclusionImage view={card.occlusion} revealed className="mt-1 max-w-xs" />}
                </div>
                <div className="text-sm">
                  <RichText text={card.cloze ? card.cloze.extra : card.back} />
                  {card.occlusionNote?.extra && card.occlusionNote.extra !== card.back && (
                    <p className="mt-1 text-xs text-muted-foreground">{card.occlusionNote.extra}</p>
                  )}
                  {card.explanation && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{card.explanation}</p>}
                  <div className="mt-1">
                    <CardSource card={card} />
                  </div>
                  {history === card.id && <CardHistory cardId={card.id} onReverted={reload} />}
                </div>
                <div className="flex flex-col items-start gap-2 md:items-end">
                  <div className="flex flex-wrap gap-1">
                    <Badge variant="secondary">{STATE_LABEL[card.state] ?? card.state}</Badge>
                    {card.state !== 'new' && <Badge variant="outline">{formatDue(card.dueAt)}</Badge>}
                    {card.lapses > 0 && <Badge variant="warning">{card.lapses} olvidos</Badge>}
                  </div>
                  <div className="flex gap-1 text-xs">
                    <button className="text-muted-foreground hover:text-foreground" onClick={() => setEditing({ id: card.id, draft: toDraft(card) })}>
                      Editar
                    </button>
                    ·
                    <button
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => setHistory(history === card.id ? null : card.id)}
                    >
                      Historial
                    </button>
                    ·
                    <button className="text-muted-foreground hover:text-foreground" onClick={() => void toggleSuspend(card)}>
                      {card.suspended ? 'Reactivar' : 'Suspender'}
                    </button>
                    ·
                    <button className="text-destructive" onClick={() => void removeCard(card)}>
                      Eliminar
                    </button>
                  </div>
                  {card.tags.length > 0 && <p className="text-xs text-muted-foreground">{card.tags.join(', ')}</p>}
                </div>
              </div>
            )
          )}
          {cards.length === 0 && <p className="p-4 text-sm text-muted-foreground">No hay tarjetas que coincidan.</p>}
        </div>
        {cards.length < total && (
          <Button variant="outline" onClick={() => void loadMore()}>
            Cargar más
          </Button>
        )}
      </div>
    </div>
  );
}

const FIELD_LABEL: Record<string, string> = {
  front: 'Pregunta',
  back: 'Respuesta',
  explanation: 'Explicación',
  source: 'Fuente',
  excerpt: 'Fragmento',
  tags: 'Etiquetas',
  deck: 'Materia',
  occlusion: 'Regiones de la imagen',
};

const EDIT_SOURCE: Record<string, string> = { agent: 'agente', web: 'tú (web)', api: 'API', revert: 'restauración' };

function CardHistory({ cardId, onReverted }: { cardId: string; onReverted: () => void }) {
  const [revisions, setRevisions] = useState<CardRevision[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ revisions: CardRevision[] }>(`/api/v1/cards/${cardId}/revisions`)
      .then((data) => setRevisions(data.revisions))
      .catch((err) => setError(err.message));
  }, [cardId]);
  if (error) return <p className="mt-2 text-xs text-destructive">{error}</p>;
  if (!revisions) return <p className="mt-2 text-xs text-muted-foreground">Cargando…</p>;
  if (revisions.length === 0) return <p className="mt-2 text-xs text-muted-foreground">Sin cambios desde que se creó.</p>;
  return (
    <ul className="mt-2 space-y-2 rounded-lg border p-2 text-xs">
      {revisions.map((revision) => (
        <li key={revision.id} className="space-y-0.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
            <span>
              {new Date(revision.changedAt).toLocaleString('es')} · {EDIT_SOURCE[revision.source] ?? revision.source}
              {revision.reason ? ` · ${revision.reason}` : ''}
            </span>
            <button
              className="underline hover:text-foreground"
              onClick={() => void api(`/api/v1/revisions/${revision.id}/revert`, { method: 'POST' }).then(onReverted)}
            >
              Restaurar lo anterior
            </button>
          </div>
          {revision.changes.map((change) =>
            change.field === 'occlusion' ? (
              <div key={change.field}>
                <span className="font-medium">{FIELD_LABEL.occlusion}</span> cambiadas
              </div>
            ) : (
              <div key={change.field}>
                <span className="font-medium">{FIELD_LABEL[change.field] ?? change.field}:</span>{' '}
                <del className="text-muted-foreground">{Array.isArray(change.before) ? change.before.join(', ') : String(change.before)}</del> →{' '}
                <ins className="no-underline">{Array.isArray(change.after) ? change.after.join(', ') : String(change.after)}</ins>
              </div>
            )
          )}
        </li>
      ))}
    </ul>
  );
}

function ImageButton({ onInsert }: { onInsert: (markdown: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
      <input
        type="file"
        accept="image/*"
        className="sr-only"
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          setBusy(true);
          setError('');
          try {
            const form = new FormData();
            form.set('file', file);
            const res = await fetch('/api/v1/media', { method: 'POST', body: form, headers: { 'x-recallforge-client': 'web' } });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error?.message ?? 'Error');
            onInsert(data.media.markdown);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Error');
          } finally {
            setBusy(false);
          }
        }}
      />
      {busy ? 'Subiendo…' : '＋ Añadir imagen'}
      {error && <span className="text-destructive">{error}</span>}
    </label>
  );
}

function CardFields({ draft, onChange }: { draft: CardDraft; onChange: (draft: CardDraft) => void }) {
  const set = (key: keyof CardDraft) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    onChange({ ...draft, [key]: event.target.value });
  return (
    <>
      <div className="space-y-1">
        <Textarea
          required
          value={draft.front}
          onChange={set('front')}
          placeholder="Pregunta, o texto con huecos: La {{c1::protamina}} revierte la {{c2::heparina}}"
          rows={3}
        />
        <ImageButton onInsert={(markdown) => onChange({ ...draft, front: `${draft.front}${draft.front ? '\n' : ''}${markdown}` })} />
      </div>
      <Textarea value={draft.back} onChange={set('back')} placeholder="Respuesta (en tarjetas con huecos: notas extra, opcional)" rows={3} />
      <Textarea value={draft.explanation} onChange={set('explanation')} placeholder="Explicación / contexto (opcional)" rows={2} />
      <div className="space-y-3">
        <Input value={draft.source} onChange={set('source')} placeholder="Fuente (libro, capítulo, página)" />
        <Input value={draft.tags} onChange={set('tags')} placeholder="Etiquetas separadas por coma" />
      </div>
    </>
  );
}
