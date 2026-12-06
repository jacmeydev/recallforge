import { bulkUpdateCards } from '@/lib/core/bulk';
import { readJson, route } from '@/lib/api/handler';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/cards/bulk
 * { cardIds? | filter?: { query?, deck?, tag?, documentId?, state? }, suspended?, deck?, addTags?, removeTags?,
 *   reset?, dueInDays?, dryRun?, reason? }
 */
export const POST = route(async ({ req, user }) =>
  bulkUpdateCards(user.id, await readJson(req), req.headers.get('x-recallforge-client') === 'web' ? 'web' : 'api')
);
