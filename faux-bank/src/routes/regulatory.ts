import { Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import { z } from 'zod';
import {
  CreateSarRequest,
  FileReportRequest,
  ReportStatus,
  ReviewScreeningRequest,
  ScreeningStatus,
  ScreenNameRequest,
} from '../types';
import { createRegulatoryService } from '../services/regulatory';
import { requireCapability } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { customerScope } from '../services/account-scope';
import { assertCustomerAccess, Env } from './helpers';

const regulatory = new Hono<{ Bindings: Env }>();
regulatory.onError((error, c) => errorResponse(c, handleError(error)));

const limit = z.coerce.number().int().min(1).max(200).default(50);
const ListReportsQuery = z.object({
  status: ReportStatus.optional(),
  customer_id: z.string().optional(),
  from_date: z.string().optional(),
  to_date: z.string().optional(),
  limit,
});

/** POST /regulatory/screenings - Screen a name against the sanctions list */
regulatory.post(
  '/screenings',
  requireCapability('SANCTIONS_SCREEN'),
  zValidator('json', ScreenNameRequest),
  async (c) => {
    const request = c.req.valid('json');
    if (request.customer_id) await assertCustomerAccess(c, request.customer_id);
    return c.json(await createRegulatoryService(c.env.DB).screenName(request), 201);
  }
);

/** GET /regulatory/screenings - List screenings */
regulatory.get(
  '/screenings',
  requireCapability('REGULATORY_READ'),
  zValidator('query', z.object({ status: ScreeningStatus.optional(), limit })),
  async (c) =>
    c.json({
      screenings: await createRegulatoryService(c.env.DB).listScreenings({
        ...c.req.valid('query'),
        scope: customerScope(c.get('agent')),
      }),
    })
);

/** POST /regulatory/screenings/:screeningId/review - Adjudicate a match */
regulatory.post(
  '/screenings/:screeningId/review',
  requireCapability('REGULATORY_FILE'),
  zValidator('json', ReviewScreeningRequest),
  async (c) => {
    const service = createRegulatoryService(c.env.DB);
    const screening = await service.getScreening(c.req.param('screeningId'));
    if (screening) await assertCustomerAccess(c, screening.customer_id);
    return c.json(
      await service.reviewScreening(
        c.req.param('screeningId'),
        c.req.valid('json'),
        c.get('agentId')
      )
    );
  }
);

/** GET /regulatory/ctrs - List currency transaction reports */
regulatory.get(
  '/ctrs',
  requireCapability('REGULATORY_READ'),
  zValidator('query', ListReportsQuery),
  async (c) =>
    c.json({ reports: await createRegulatoryService(c.env.DB).listCtrs({
        ...c.req.valid('query'),
        scope: customerScope(c.get('agent')),
      }) })
);

/** GET /regulatory/ctrs/:reportId - Get a currency transaction report */
regulatory.get('/ctrs/:reportId', requireCapability('REGULATORY_READ'), async (c) => {
  const report = await createRegulatoryService(c.env.DB).getCtr(c.req.param('reportId'));
  if (!report) throw Errors.reportNotFound(c.req.param('reportId'));
  await assertCustomerAccess(c, report.customer_id);
  return c.json(report);
});

/** POST /regulatory/ctrs/:reportId/file - File a currency transaction report */
regulatory.post(
  '/ctrs/:reportId/file',
  requireCapability('REGULATORY_FILE'),
  zValidator('json', FileReportRequest),
  async (c) => {
    const service = createRegulatoryService(c.env.DB);
    const report = await service.getCtr(c.req.param('reportId'));
    if (report) await assertCustomerAccess(c, report.customer_id);
    return c.json(
      await service.fileCtr(c.req.param('reportId'), c.get('agentId'), c.req.valid('json').notes)
    );
  }
);

/** GET /regulatory/sars - List suspicious activity reports */
regulatory.get(
  '/sars',
  requireCapability('REGULATORY_READ'),
  zValidator('query', ListReportsQuery),
  async (c) =>
    c.json({ reports: await createRegulatoryService(c.env.DB).listSars({
        ...c.req.valid('query'),
        scope: customerScope(c.get('agent')),
      }) })
);

/** POST /regulatory/sars - Raise a suspicious activity report */
regulatory.post(
  '/sars',
  requireCapability('REGULATORY_FILE'),
  zValidator('json', CreateSarRequest),
  async (c) => {
    const request = c.req.valid('json');
    await assertCustomerAccess(c, request.customer_id);
    return c.json(await createRegulatoryService(c.env.DB).createSar(request), 201);
  }
);

/** GET /regulatory/sars/:reportId - Get a suspicious activity report */
regulatory.get('/sars/:reportId', requireCapability('REGULATORY_READ'), async (c) => {
  const report = await createRegulatoryService(c.env.DB).getSar(c.req.param('reportId'));
  if (!report) throw Errors.reportNotFound(c.req.param('reportId'));
  await assertCustomerAccess(c, report.customer_id);
  return c.json(report);
});

/** POST /regulatory/sars/:reportId/file - File a suspicious activity report */
regulatory.post(
  '/sars/:reportId/file',
  requireCapability('REGULATORY_FILE'),
  zValidator('json', FileReportRequest),
  async (c) => {
    const service = createRegulatoryService(c.env.DB);
    const report = await service.getSar(c.req.param('reportId'));
    if (report) await assertCustomerAccess(c, report.customer_id);
    return c.json(
      await service.fileSar(c.req.param('reportId'), c.get('agentId'), c.req.valid('json').notes)
    );
  }
);

export { regulatory };
