import { listTags, renameTag } from '@/lib/core/bulk';
import { badRequest } from '@/lib/core/errors';
import { queryParams, readJson, route } from '@/lib/api/handler';

export const dynamic = 'force-dynamic';

/** GET /api/v1/tags?deck= — tags in use with their card counts. */
export const GET = route(({ req, user }) => ({ tags: listTags(user.id, queryParams(req).deck as string | undefined) }));

/** POST /api/v1/tags — { from, to }: rename a tag (and its subtags) on every card. */
export const POST = route(async ({ req, user }) => {
  const { from, to } = await readJson(req);
  if (typeof from !== 'string' || typeof to !== 'string') throw badRequest('from and to are required');
  return renameTag(user.id, from, to, 'api');
});
