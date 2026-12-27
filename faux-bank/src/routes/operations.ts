import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { AccountId, GenerateStatementRequest, RunJobRequest, ScheduledJobName } from '../types';
import { createSchedulerService } from '../services/scheduler';
import { createStatementService } from '../services/statements';
import { requireCapability } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { assertAccountAccess, canAccessAccount, Env } from './helpers';

const operations = new Hono<{ Bindings: Env }>();
operations.onError((error, c) => errorResponse(c, handleError(error)));

const BusinessDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const limit = z.coerce.number().int().min(1).max(200).default(50);

/** POST /operations/jobs - Run one job */
operations.post(
  '/jobs',
  requireCapability('JOB_RUN'),
  zValidator('json', RunJobRequest),
  async (c) => {
    const { job_name, business_date, force } = c.req.valid('json');
    return c.json(
      await createSchedulerService(c.env.DB).runJob(job_name, business_date, force),
      201
    );
  }
);

/** POST /operations/end-of-day - Run the full cycle for a date */
operations.post(
  '/end-of-day',
  requireCapability('JOB_RUN'),
  zValidator('json', z.object({ business_date: BusinessDate })),
  async (c) =>
    c.json({
      runs: await createSchedulerService(c.env.DB).runEndOfDay(c.req.valid('json').business_date),
    })
);

/** GET /operations/jobs - Job run history */
operations.get(
  '/jobs',
  requireCapability('JOB_RUN'),
  zValidator(
    'query',
    z.object({
      job_name: ScheduledJobName.optional(),
      business_date: BusinessDate.optional(),
      limit,
    })
  ),
  async (c) =>
    c.json({ runs: await createSchedulerService(c.env.DB).listRuns(c.req.valid('query')) })
);

/** GET /operations/settlements - Merchant settlements */
operations.get(
  '/settlements',
  requireCapability('MERCHANT_PROCESSING'),
  zValidator(
    'query',
    z.object({
      merchant_account_id: AccountId.optional(),
      settlement_date: BusinessDate.optional(),
      limit,
    })
  ),
  async (c) => {
    const found = await createSchedulerService(c.env.DB).listSettlements(c.req.valid('query'));
    return c.json({
      settlements: found.filter((s) => canAccessAccount(c, s.merchant_account_id)),
    });
  }
);

/** POST /operations/statements - Generate a statement for any past period */
operations.post(
  '/statements',
  requireCapability('STATEMENT_READ'),
  zValidator('json', GenerateStatementRequest),
  async (c) => {
    const { account_id, period_start, period_end } = c.req.valid('json');
    assertAccountAccess(c, account_id);
    const service = createStatementService(c.env.DB);
    return c.json(await service.generateStatement(account_id, period_start, period_end), 201);
  }
);

/** GET /operations/statements - List an account's statements */
operations.get(
  '/statements',
  requireCapability('STATEMENT_READ'),
  zValidator('query', z.object({ account_id: AccountId, limit })),
  async (c) => {
    const query = c.req.valid('query');
    assertAccountAccess(c, query.account_id);
    const service = createStatementService(c.env.DB);
    return c.json({ statements: await service.listStatements(query.account_id, query.limit) });
  }
);

/** GET /operations/statements/:statementId - Get a statement */
operations.get('/statements/:statementId', requireCapability('STATEMENT_READ'), async (c) => {
  const statement = await createStatementService(c.env.DB).getStatement(
    c.req.param('statementId')
  );
  if (!statement) throw Errors.validationError({ statement_id: ['Statement not found'] });
  assertAccountAccess(c, statement.account_id);
  return c.json(statement);
});

export { operations };
