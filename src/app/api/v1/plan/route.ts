import { planExam } from '@/lib/core/planning';
import { queryParams, route } from '@/lib/api/handler';

export const dynamic = 'force-dynamic';

/** GET /api/v1/plan?deck=&examDate=YYYY-MM-DD&reviewDays= — what it takes to be ready for the exam. */
export const GET = route(({ req, user }) => planExam(user.id, queryParams(req, ['reviewDays'])));
