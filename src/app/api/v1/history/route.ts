import { getReviewHistory } from '@/lib/core/history';
import { queryParams, route } from '@/lib/api/handler';

export const dynamic = 'force-dynamic';

/** GET /api/v1/history?period=today|yesterday|week|month|all&from=&to=&deck=&tag=&cardId=&rating=&includePractice=&limit= */
export const GET = route(({ req, user }) => {
  const { includePractice, ...params } = queryParams(req, ['limit']);
  return getReviewHistory(user.id, { ...params, ...(includePractice !== undefined ? { includePractice: includePractice === 'true' } : {}) });
});
