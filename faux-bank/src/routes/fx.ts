import { Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import {
  ExecuteFxConversionRequest,
  GetFxQuoteRequest,
  SetExchangeRateRequest,
} from '../types';
import { createFxService } from '../services/fx';
import { requireCapability } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { assertAccountAccess, withMovementLimits, Env } from './helpers';

const fx = new Hono<{ Bindings: Env }>();
fx.onError((error, c) => errorResponse(c, handleError(error)));

/** GET /fx/rates - The rate book */
fx.get('/rates', requireCapability('FX_READ'), async (c) =>
  c.json({ rates: await createFxService(c.env.DB).listRates() })
);

/** PUT /fx/rates - Set a pair's mid rate and spread */
fx.put(
  '/rates',
  requireCapability('RATE_MANAGE'),
  zValidator('json', SetExchangeRateRequest),
  async (c) => c.json(await createFxService(c.env.DB).setRate(c.req.valid('json')))
);

/** POST /fx/quotes - Lock a rate for a short window */
fx.post(
  '/quotes',
  requireCapability('FX_READ'),
  zValidator('json', GetFxQuoteRequest),
  async (c) =>
    c.json(await createFxService(c.env.DB).createQuote(c.req.valid('json'), c.get('agentId')), 201)
);

/** POST /fx/conversions - Execute a quote */
fx.post(
  '/conversions',
  requireCapability('FX_TRADE'),
  zValidator('json', ExecuteFxConversionRequest),
  async (c) => {
    const request = c.req.valid('json');
    assertAccountAccess(c, request.from_account_id, request.to_account_id);
    const service = createFxService(c.env.DB);
    const quote = await service.getQuote(request.quote_id);
    if (!quote) throw Errors.validationError({ quote_id: ['Quote not found'] });
    return c.json(await withMovementLimits(c, 'FX_CONVERSION', quote.sell_amount, () =>
        service.executeQuote(request, c.get('agentId'))
      ), 201);
  }
);

export { fx };
