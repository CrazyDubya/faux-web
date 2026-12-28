import { Context, Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import { z } from 'zod';
import {
  DelinquencyBucket,
  DisburseEscrowRequest,
  Loan,
  LoanPaymentRequest,
  LoanStatus,
  OriginateLoanRequest,
  PayoffQuoteRequest,
  UpdateEscrowRequest,
} from '../types';
import { accountScope } from '../services/account-scope';
import { createLoanService, previewAmortization } from '../services/loans';
import { requireCapability } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { assertAccountAccess, assertCustomerAccess, assertTransactionType, withMovementLimits, Env } from './helpers';

const loans = new Hono<{ Bindings: Env }>();
loans.onError((error, c) => errorResponse(c, handleError(error)));

async function loadLoan(c: Context, loanId: string): Promise<Loan> {
  const loan = await createLoanService(c.env.DB).getLoan(loanId);
  if (!loan) throw Errors.loanNotFound(loanId);
  assertAccountAccess(c, loan.account_id);
  return loan;
}

/** POST /loans - Originate and disburse a loan */
loans.post(
  '/',
  requireCapability('LOAN_ORIGINATE'),
  zValidator('json', OriginateLoanRequest),
  async (c) => {
    const request = c.req.valid('json');
    await assertCustomerAccess(c, request.customer_id);
    if (request.disbursement_account_id) assertAccountAccess(c, request.disbursement_account_id);
    const service = createLoanService(c.env.DB);
    return c.json(await withMovementLimits(c, 'LOAN_DISBURSEMENT', request.principal.value, () =>
        service.originateLoan(request, c.get('agentId'))
      ), 201);
  }
);

/** GET /loans - List loans */
loans.get(
  '/',
  requireCapability('LOAN_READ'),
  zValidator(
    'query',
    z.object({
      customer_id: z.string().optional(),
      status: LoanStatus.optional(),
      delinquency_bucket: DelinquencyBucket.optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    })
  ),
  async (c) => {
    const found = await createLoanService(c.env.DB).listLoans({
      ...c.req.valid('query'),
      scope: accountScope(c.get('agent')),
    });
    return c.json({ loans: found });
  }
);

/** GET /loans/preview - Price a loan without creating it */
loans.get(
  '/preview',
  requireCapability('LOAN_READ'),
  zValidator(
    'query',
    z.object({
      principal: z.coerce.number().int().positive(),
      interest_rate_bps: z.coerce.number().int().min(0).max(50000),
      term_months: z.coerce.number().int().min(1).max(480),
    })
  ),
  (c) => {
    const { principal, interest_rate_bps, term_months } = c.req.valid('query');
    return c.json(previewAmortization(principal, interest_rate_bps, term_months));
  }
);

/** GET /loans/:loanId - Get a loan */
loans.get('/:loanId', requireCapability('LOAN_READ'), async (c) =>
  c.json(await loadLoan(c, c.req.param('loanId')))
);

/** GET /loans/:loanId/schedule - Amortization schedule */
loans.get('/:loanId/schedule', requireCapability('LOAN_READ'), async (c) => {
  const loan = await loadLoan(c, c.req.param('loanId'));
  return c.json({ schedule: await createLoanService(c.env.DB).getSchedule(loan.id) });
});

/** GET /loans/:loanId/payoff - Quote the amount that retires the loan */
loans.get(
  '/:loanId/payoff',
  requireCapability('LOAN_READ'),
  zValidator('query', PayoffQuoteRequest),
  async (c) => {
    const loan = await loadLoan(c, c.req.param('loanId'));
    return c.json(await createLoanService(c.env.DB).getPayoffQuote(loan.id, c.req.valid('query')));
  }
);

/** POST /loans/:loanId/payments - Make a payment */
loans.post(
  '/:loanId/payments',
  requireCapability('LOAN_SERVICE'),
  zValidator('json', LoanPaymentRequest),
  async (c) => {
    const request = c.req.valid('json');
    const loan = await loadLoan(c, c.req.param('loanId'));
    assertAccountAccess(c, request.from_account_id);
    const service = createLoanService(c.env.DB);
    return c.json(await withMovementLimits(c, 'LOAN_PAYMENT', request.amount.value, () =>
        service.makePayment(loan.id, request, c.get('agentId'))
      ), 201);
  }
);

/** PATCH /loans/:loanId/escrow - Update annual tax and insurance */
loans.patch(
  '/:loanId/escrow',
  requireCapability('LOAN_SERVICE'),
  zValidator('json', UpdateEscrowRequest),
  async (c) => {
    const loan = await loadLoan(c, c.req.param('loanId'));
    return c.json(await createLoanService(c.env.DB).updateEscrow(loan.id, c.req.valid('json')));
  }
);

/** POST /loans/:loanId/escrow/disburse - Pay a tax or insurance bill */
loans.post(
  '/:loanId/escrow/disburse',
  requireCapability('LOAN_SERVICE'),
  zValidator('json', DisburseEscrowRequest),
  async (c) => {
    const loan = await loadLoan(c, c.req.param('loanId'));
    assertTransactionType(c, 'ESCROW');
    const service = createLoanService(c.env.DB);
    return c.json(await service.disburseEscrow(loan.id, c.req.valid('json'), c.get('agentId')));
  }
);

/** POST /loans/:loanId/escrow/analysis - Run the annual escrow analysis */
loans.post('/:loanId/escrow/analysis', requireCapability('LOAN_SERVICE'), async (c) => {
  const loan = await loadLoan(c, c.req.param('loanId'));
  return c.json(await createLoanService(c.env.DB).runEscrowAnalysis(loan.id));
});

export { loans };
