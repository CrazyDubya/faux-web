import { Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import { z } from 'zod';
import { AccountId, GenerateStatementRequest, RunJobRequest, ScheduledJobName } from '../types';
import { accountScope } from '../services/account-scope';
import { createConsoleService, EDITABLE_FEES, EditableFee } from '../services/console';
import { createSchedulerService } from '../services/scheduler';
import { createStatementService } from '../services/statements';
import { requireCapability } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { assertAccountAccess, canAccessAccount, Env } from './helpers';

const operations = new Hono<{ Bindings: Env }>();
operations.onError((error, c) => errorResponse(c, handleError(error)));

const BusinessDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const limit = z.coerce.number().int().min(1).max(200).default(50);

/** GET /operations/summary - Overview figures for the simulated day */
operations.get('/summary', requireCapability('ACCOUNT_READ'), requireCapability('TRANSACTION_READ'), async (c) =>
  c.json(await createConsoleService(c.env.DB).getSummary(accountScope(c.get('agent'))))
);

const FeeChanges = z
  .object(
    Object.fromEntries(
      EDITABLE_FEES.map((key) => [
        key,
        // Basis points stop at 100%; flat fees at F$10,000.
        z.number().int().min(0).max(key.endsWith('_bps') ? 10_000 : 1_000_000).optional(),
      ])
    ) as Record<EditableFee, z.ZodOptional<z.ZodNumber>>
  )
  .strict()
  .refine((fees) => Object.keys(fees).length > 0, 'Name at least one fee to change');

/** GET /operations/config - The fee schedule */
operations.get('/config', requireCapability('RATE_MANAGE'), async (c) =>
  c.json({ config: await createConsoleService(c.env.DB).listFees() })
);

/** PATCH /operations/config - Change fees; applies from the next charge */
operations.patch(
  '/config',
  requireCapability('RATE_MANAGE'),
  zValidator('json', FeeChanges),
  async (c) => {
    const service = createConsoleService(c.env.DB);
    await service.updateFees(c.req.valid('json'), c.get('agentId'));
    return c.json({ config: await service.listFees() });
  }
);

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
