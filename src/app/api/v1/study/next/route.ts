import { nextCard } from '@/lib/core/study';
import { queryParams, route } from '@/lib/api/handler';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/study/next?deck=&tag=&mode=normal|exam|quick|mistakes&format=recall|typing|multiple_choice|true_false
 *   &cardIds=a,b,c&since=&days=
 * Next card to ask (question only, plus choices or a statement for the practice formats).
 * cardIds: custom session over those cards; mode=mistakes: cards failed in the last `days`.
 * Both return session.since, to pass back on the next calls.
 */
export const GET = route(({ req, user }) => {
  const { cardIds, ...params } = queryParams(req, ['days']);
  return nextCard(user.id, { ...params, ...(cardIds ? { cardIds: String(cardIds).split(',').filter(Boolean) } : {}) });
});
