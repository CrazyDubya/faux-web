import { Context, Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import { z } from 'zod';
import {
  OpenDisputeRequest,
  KycVerificationRequest,
  DisputeStatus,
  KycStatus,
  formatAmount,
} from '../types';
import { createComplianceService } from '../services/compliance';
import { createLedgerService } from '../services/ledger';
import { accountScope, customerScope } from '../services/account-scope';
import { requireCapability, validateTransactionAccess } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { assertCustomerAccess } from './helpers';

type Env = {
  DB: D1Database;
  SESSIONS: KVNamespace;
};

const compliance = new Hono<{ Bindings: Env }>();

/** Throw if a payment touched no account in the agent's scope. */
async function assertPaymentAccess(c: Context, transactionId: string): Promise<void> {
  const payment = await createLedgerService(c.env.DB).getTransaction(transactionId);
  if (payment && !(await validateTransactionAccess(c, payment.debit_account, payment.credit_account))) {
    throw Errors.insufficientPermissions('Agent does not have access to this transaction');
  }
}

/** As above, for the payment a dispute is about. */
async function assertDisputeAccess(c: Context, disputeId: string): Promise<void> {
  const dispute = await createComplianceService(c.env.DB).getDispute(disputeId);
  if (dispute) await assertPaymentAccess(c, dispute.transaction_id);
}

// ============ KYC ENDPOINTS ============

/**
 * POST /compliance/kyc/verify - Submit KYC verification
 */
compliance.post(
  '/kyc/verify',
  requireCapability('COMPLIANCE_WRITE'),
  zValidator('json', KycVerificationRequest),
  async (c) => {
    try {
      const request = c.req.valid('json');
      const complianceService = createComplianceService(c.env.DB);

      await assertCustomerAccess(c, request.customer_id);
      const result = await complianceService.submitKycVerification(request);

      return c.json(result, 202);
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * GET /compliance/kyc - List KYC verifications
 */
compliance.get(
  '/kyc',
  requireCapability('COMPLIANCE_READ'),
  zValidator(
    'query',
    z.object({ customer_id: z.string().optional(), status: KycStatus.optional() })
  ),
  async (c) => {
    try {
      const service = createComplianceService(c.env.DB);
      return c.json({ verifications: await service.listKycVerifications({ ...c.req.valid('query'), scope: customerScope(c.get('agent')) }) });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * POST /compliance/kyc/:verificationId/review - Approve or reject
 */
compliance.post(
  '/kyc/:verificationId/review',
  requireCapability('COMPLIANCE_WRITE'),
  zValidator('json', z.object({ approved: z.boolean(), notes: z.string().max(512).optional() })),
  async (c) => {
    try {
      const { approved, notes } = c.req.valid('json');
      const id = c.req.param('verificationId');
      const service = createComplianceService(c.env.DB);
      const verification = await service.getKycVerification(id);
      if (verification) await assertCustomerAccess(c, verification.customer_id);
      await service.reviewKyc(id, approved, notes, c.get('agentId'));
      return c.json({ success: true, status: approved ? 'APPROVED' : 'REJECTED' });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * GET /compliance/kyc/:verificationId/status - Get verification status
 */
compliance.get(
  '/kyc/:verificationId/status',
  requireCapability('COMPLIANCE_READ'),
  async (c) => {
    try {
      const verificationId = c.req.param('verificationId');
      const complianceService = createComplianceService(c.env.DB);

      const verification = await complianceService.getKycVerification(verificationId);

      if (!verification) {
        return errorResponse(c, Errors.validationError({
          verification_id: ['Verification not found'],
        }));
      }
      await assertCustomerAccess(c, verification.customer_id);

      return c.json({
        verification_id: verification.id,
        customer_id: verification.customer_id,
        verification_type: verification.verification_type,
        status: verification.status,
        created_at: verification.created_at,
        updated_at: verification.updated_at,
        expires_at: verification.expires_at,
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

// ============ DISPUTE ENDPOINTS ============

/**
 * POST /compliance/disputes - Open dispute
 */
compliance.post(
  '/disputes',
  requireCapability('COMPLIANCE_WRITE'),
  zValidator('json', OpenDisputeRequest),
  async (c) => {
    try {
      const request = c.req.valid('json');
      const complianceService = createComplianceService(c.env.DB);

      await assertPaymentAccess(c, request.transaction_id);
      const result = await complianceService.openDispute(request, c.get('agentId'));

      return c.json({
        dispute_id: result.dispute_id,
        status: result.status,
        provisional_credit: result.provisional_credit
          ? formatAmount(result.provisional_credit)
          : undefined,
        respond_by: result.respond_by,
      }, 201);
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * GET /compliance/disputes/:disputeId - Get dispute details
 */
compliance.get(
  '/disputes/:disputeId',
  requireCapability('COMPLIANCE_READ'),
  async (c) => {
    try {
      const disputeId = c.req.param('disputeId');
      const complianceService = createComplianceService(c.env.DB);

      await assertDisputeAccess(c, disputeId);
      const dispute = await complianceService.getDispute(disputeId);

      if (!dispute) {
        return errorResponse(c, Errors.validationError({
          dispute_id: ['Dispute not found'],
        }));
      }

      return c.json({
        ...dispute,
        provisional_credit_amount: dispute.provisional_credit_amount
          ? formatAmount({ value: dispute.provisional_credit_amount, currency: 'FXUSD' })
          : undefined,
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

// List disputes query params
const ListDisputesQuery = z.object({
  customer_id: z.string().optional(),
  status: DisputeStatus.optional(),
});

/**
 * GET /compliance/disputes - List disputes
 */
compliance.get(
  '/disputes',
  requireCapability('COMPLIANCE_READ'),
  zValidator('query', ListDisputesQuery),
  async (c) => {
    try {
      const query = c.req.valid('query');
      const complianceService = createComplianceService(c.env.DB);

      const disputes = await complianceService.listDisputes({
        ...query,
        scope: accountScope(c.get('agent')),
      });

      return c.json({
        disputes: disputes.map(d => ({
          ...d,
          provisional_credit_amount: d.provisional_credit_amount
            ? formatAmount({ value: d.provisional_credit_amount, currency: 'FXUSD' })
            : undefined,
        })),
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

// Evidence submission schema
const EvidenceRequest = z.object({
  evidence_type: z.string(),
  description: z.string(),
  documents: z.array(z.object({
    type: z.string(),
    reference: z.string(),
  })).optional(),
  notes: z.string().optional(),
});

/**
 * POST /compliance/disputes/:disputeId/evidence - Submit evidence
 */
compliance.post(
  '/disputes/:disputeId/evidence',
  requireCapability('COMPLIANCE_WRITE'),
  zValidator('json', EvidenceRequest),
  async (c) => {
    try {
      const disputeId = c.req.param('disputeId');
      const evidence = c.req.valid('json');
      const complianceService = createComplianceService(c.env.DB);

      await assertDisputeAccess(c, disputeId);
      await complianceService.submitEvidence(disputeId, evidence);

      return c.json({ success: true, status: 'UNDER_REVIEW' });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * POST /compliance/disputes/:disputeId/resolve - Decide a dispute
 */
compliance.post(
  '/disputes/:disputeId/resolve',
  requireCapability('COMPLIANCE_WRITE'),
  zValidator(
    'json',
    z.object({ resolution: z.enum(['CUSTOMER', 'MERCHANT']), notes: z.string().max(512).optional() })
  ),
  async (c) => {
    try {
      const { resolution, notes } = c.req.valid('json');
      const id = c.req.param('disputeId');
      await assertDisputeAccess(c, id);
      await createComplianceService(c.env.DB).resolveDispute(id, resolution, notes, c.get('agentId'));
      return c.json({ success: true, status: `RESOLVED_${resolution}` });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

export { compliance };
