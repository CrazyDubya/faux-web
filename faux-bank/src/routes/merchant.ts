import { Context, Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import { z } from 'zod';
import {
  AuthorizationStatus,
  CardAuthorizationRequest,
  CaptureRequest,
  RefundRequest,
  formatAmount,
} from '../types';
import { accountScope } from '../services/account-scope';
import { createLedgerService } from '../services/ledger';
import { createMerchantService } from '../services/merchant';
import { requireCapability } from '../middleware/auth';
import { checkTransactionRateLimit } from '../middleware/rate-limit';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { isDevelopment } from '../utils/environment';
import { assertAccountAccess, assertTransactionType } from './helpers';

type Env = {
  DB: D1Database;
  SESSIONS: KVNamespace;
  ENVIRONMENT?: string;
};

const merchant = new Hono<{ Bindings: Env }>();

/** Throw if an authorization belongs to a merchant outside the agent's scope. */
async function assertAuthorizationAccess(c: Context, authorizationId: string): Promise<void> {
  const authorization = await createMerchantService(c.env.DB).getAuthorization(authorizationId);
  if (authorization) assertAccountAccess(c, authorization.merchant_account_id);
}

/** Throw if a payment went to an account outside the agent's scope. */
async function assertPayeeAccess(c: Context, transactionId: string): Promise<void> {
  const transaction = await createLedgerService(c.env.DB).getTransaction(transactionId);
  if (transaction) assertAccountAccess(c, transaction.credit_account);
}

const ListAuthorizationsQuery = z.object({
  q: z.string().max(64).optional(),
  status: AuthorizationStatus.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

/**
 * GET /commercial/merchant/authorizations - List card authorizations
 */
merchant.get(
  '/authorizations',
  requireCapability('MERCHANT_PROCESSING'),
  zValidator('query', ListAuthorizationsQuery),
  async (c) => {
    try {
      return c.json(
        await createMerchantService(c.env.DB).listAuthorizations({
          ...c.req.valid('query'),
          scope: accountScope(c.get('agent')),
        })
      );
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * POST /commercial/merchant/authorize - Authorize card transaction
 */
merchant.post(
  '/authorize',
  requireCapability('MERCHANT_PROCESSING'),
  zValidator('json', CardAuthorizationRequest),
  async (c) => {
    try {
      const request = c.req.valid('json');
      const agentId = c.get('agentId');

      assertAccountAccess(c, request.merchant_account);
      assertTransactionType(c, 'AUTHORIZATION');

      // Check transaction rate limit
      const withinRateLimit = await checkTransactionRateLimit(c, request.amount.value);
      if (!withinRateLimit) {
        return errorResponse(c, Errors.velocityExceeded('transactions_per_minute'));
      }

      const merchantService = createMerchantService(c.env.DB, { testCards: isDevelopment(c.env) });
      const result = await merchantService.authorize(request, agentId);

      // Return appropriate status code based on authorization result
      const statusCode = result.status === 'APPROVED' ? 200 : 422;

      return c.json({
        authorization_id: result.authorization_id,
        status: result.status,
        decline_reason: result.decline_reason,
        amount_authorized: formatAmount(result.amount_authorized),
        expires_at: result.expires_at,
      }, statusCode as 200 | 422);
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * POST /commercial/merchant/capture - Capture authorized amount
 */
merchant.post(
  '/capture',
  requireCapability('MERCHANT_PROCESSING'),
  zValidator('json', CaptureRequest),
  async (c) => {
    try {
      const request = c.req.valid('json');
      const agentId = c.get('agentId');

      const merchantService = createMerchantService(c.env.DB);
      await assertAuthorizationAccess(c, request.authorization_id);
      assertTransactionType(c, 'CAPTURE');
      const result = await merchantService.capture(request, agentId);

      return c.json({
        transaction_id: result.transaction_id,
        amount_captured: formatAmount(result.amount_captured),
        settles_at: result.settles_at,
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * POST /commercial/merchant/refund - Process refund
 */
merchant.post(
  '/refund',
  requireCapability('MERCHANT_PROCESSING'),
  zValidator('json', RefundRequest),
  async (c) => {
    try {
      const request = c.req.valid('json');
      const agentId = c.get('agentId');

      const merchantService = createMerchantService(c.env.DB);
      await assertPayeeAccess(c, request.original_transaction_id);
      assertTransactionType(c, 'REFUND');
      const transaction = await merchantService.refund(request, agentId);

      return c.json({
        ...transaction,
        amount: formatAmount(transaction.amount),
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

// Void request schema
const VoidRequest = z.object({
  authorization_id: z.string(),
});

/**
 * POST /commercial/merchant/void - Void authorization
 */
merchant.post(
  '/void',
  requireCapability('MERCHANT_PROCESSING'),
  zValidator('json', VoidRequest),
  async (c) => {
    try {
      const { authorization_id } = c.req.valid('json');

      const merchantService = createMerchantService(c.env.DB);
      await assertAuthorizationAccess(c, authorization_id);
      await merchantService.void(authorization_id);

      return c.json({ success: true });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

// Chargeback request schema
const ChargebackRequest = z.object({
  transaction_id: z.string().uuid(),
  reason_code: z.enum(['FRAUD', 'DUPLICATE', 'NOT_RECEIVED', 'NOT_AS_DESCRIBED', 'CANCELED']),
  amount: z.object({
    value: z.number().int().positive(),
    currency: z.enum(['FXUSD', 'FXEUR', 'FXGBP']).default('FXUSD'),
  }).optional(),
});

/**
 * POST /commercial/merchant/chargeback - Simulate chargeback
 */
merchant.post(
  '/chargeback',
  requireCapability('MERCHANT_PROCESSING'),
  zValidator('json', ChargebackRequest),
  async (c) => {
    try {
      const request = c.req.valid('json');
      const agentId = c.get('agentId');

      const merchantService = createMerchantService(c.env.DB);
      await assertPayeeAccess(c, request.transaction_id);
      assertTransactionType(c, 'CHARGEBACK');
      const result = await merchantService.simulateChargeback(
        request.transaction_id,
        request.reason_code,
        request.amount,
        agentId
      );

      return c.json(result, 201);
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

export { merchant };
