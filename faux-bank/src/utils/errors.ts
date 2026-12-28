import { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { FauxBankError, ERROR_CODES } from '../types';

/**
 * Custom error class for FauxBank errors
 */
export class FauxBankAPIError extends Error {
  code: string;
  statusCode: number;
  details?: Record<string, unknown>;
  traceId?: string;

  constructor(
    code: string,
    message: string,
    statusCode: number = 400,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'FauxBankAPIError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
    this.traceId = generateTraceId();
  }

  toJSON(): FauxBankError {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
      trace_id: this.traceId,
    };
  }
}

/**
 * Generate a trace ID for request tracking
 */
export function generateTraceId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let result = 'trace-';
  for (let i = 0; i < 12; i++) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
}

/**
 * Pre-defined error factory functions
 */
export const Errors = {
  invalidCredentials: (details?: Record<string, unknown>) =>
    new FauxBankAPIError(
      ERROR_CODES.INVALID_CREDENTIALS,
      'Invalid or missing authentication token',
      401,
      details
    ),

  tokenExpired: () =>
    new FauxBankAPIError(
      ERROR_CODES.TOKEN_EXPIRED,
      'Authentication token has expired',
      401
    ),

  insufficientPermissions: (capability: string) =>
    new FauxBankAPIError(
      ERROR_CODES.INSUFFICIENT_PERMISSIONS,
      `Agent lacks ${capability} capability`,
      403,
      { required_capability: capability }
    ),

  agentNotFound: (agentId: string) =>
    new FauxBankAPIError(ERROR_CODES.AGENT_NOT_FOUND, `Agent ${agentId} not found`, 404, {
      agent_id: agentId,
    }),

  /** For the accounts and customer records through which the bank itself trades. */
  bankRecord: (id: string) =>
    new FauxBankAPIError(
      ERROR_CODES.INSUFFICIENT_PERMISSIONS,
      `${id} belongs to the bank and cannot be used this way`,
      403,
      { id }
    ),

  accountNotFound: (accountId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.ACCOUNT_NOT_FOUND,
      `Account ${accountId} not found`,
      404,
      { account_id: accountId }
    ),

  accountFrozen: (accountId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.ACCOUNT_FROZEN,
      `Account ${accountId} is frozen`,
      403,
      { account_id: accountId }
    ),

  accountClosed: (accountId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.ACCOUNT_CLOSED,
      `Account ${accountId} is closed`,
      403,
      { account_id: accountId }
    ),

  invalidAccountFormat: (accountId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.INVALID_ACCOUNT_FORMAT,
      'Invalid account format. Expected alpha-only ID: XX-XXXX-XXXXXXXX-XX',
      400,
      { provided: accountId }
    ),

  insufficientFunds: (accountId: string, available: number, requested: number) =>
    new FauxBankAPIError(
      ERROR_CODES.INSUFFICIENT_FUNDS,
      'Insufficient funds in debit account',
      422,
      { account_id: accountId, available, requested }
    ),

  limitExceeded: (limitType: string, limit: number, attempted: number) =>
    new FauxBankAPIError(
      ERROR_CODES.LIMIT_EXCEEDED,
      `${limitType} limit exceeded`,
      422,
      { limit_type: limitType, limit, attempted }
    ),

  duplicateTransaction: (idempotencyKey: string) =>
    new FauxBankAPIError(
      ERROR_CODES.DUPLICATE_TRANSACTION,
      'Duplicate transaction detected',
      409,
      { idempotency_key: idempotencyKey }
    ),

  invalidAmount: (reason: string) =>
    new FauxBankAPIError(
      ERROR_CODES.INVALID_AMOUNT,
      `Invalid amount: ${reason}`,
      400
    ),

  currencyMismatch: (expected: string, provided: string) =>
    new FauxBankAPIError(
      ERROR_CODES.CURRENCY_MISMATCH,
      'Currency mismatch between accounts',
      400,
      { expected, provided }
    ),

  kycRequired: (customerId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.KYC_REQUIRED,
      'KYC verification required',
      403,
      { customer_id: customerId }
    ),

  transactionBlocked: (reason: string) =>
    new FauxBankAPIError(
      ERROR_CODES.TRANSACTION_BLOCKED,
      `Transaction blocked: ${reason}`,
      403
    ),

  reviewRequired: (transactionId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.REVIEW_REQUIRED,
      'Transaction requires manual review',
      403,
      { transaction_id: transactionId }
    ),

  tooManyRequests: (retryAfter: number) =>
    new FauxBankAPIError(
      ERROR_CODES.TOO_MANY_REQUESTS,
      `Rate limit exceeded. Retry after ${retryAfter} seconds.`,
      429,
      { retry_after: retryAfter }
    ),

  velocityExceeded: (metric: string) =>
    new FauxBankAPIError(
      ERROR_CODES.VELOCITY_EXCEEDED,
      `Velocity limit exceeded for ${metric}`,
      429,
      { metric }
    ),

  internalError: (message?: string) =>
    new FauxBankAPIError(
      ERROR_CODES.INTERNAL_ERROR,
      message || 'An internal error occurred',
      500
    ),

  serviceUnavailable: (service?: string) =>
    new FauxBankAPIError(
      ERROR_CODES.SERVICE_UNAVAILABLE,
      service ? `${service} is temporarily unavailable` : 'Service temporarily unavailable',
      503
    ),

  validationError: (errors: Record<string, string[]>) =>
    new FauxBankAPIError(
      'FB-0001',
      'Validation failed',
      400,
      { validation_errors: errors }
    ),

  // ---------------------------------------------------------------------------
  // FX
  // ---------------------------------------------------------------------------

  fxRateUnavailable: (base: string, quote: string) =>
    new FauxBankAPIError(
      ERROR_CODES.FX_RATE_UNAVAILABLE,
      `No exchange rate available for ${base}/${quote}`,
      422,
      { base_currency: base, quote_currency: quote }
    ),

  fxQuoteExpired: (quoteId: string, expiredAt: string) =>
    new FauxBankAPIError(
      ERROR_CODES.FX_QUOTE_EXPIRED,
      'Exchange rate quote has expired',
      422,
      { quote_id: quoteId, expired_at: expiredAt }
    ),

  // ---------------------------------------------------------------------------
  // Customers and compliance
  // ---------------------------------------------------------------------------

  customerNotFound: (customerId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.CUSTOMER_NOT_FOUND,
      `Customer ${customerId} not found`,
      404,
      { customer_id: customerId }
    ),

  cipRequired: (customerId: string, cipStatus: string) =>
    new FauxBankAPIError(
      ERROR_CODES.CIP_REQUIRED,
      'Customer identification program check must be completed first',
      403,
      { customer_id: customerId, cip_status: cipStatus }
    ),

  sanctionsMatch: (subjectName: string, score: number, screeningId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.SANCTIONS_MATCH,
      'Subject matched a sanctions list entry and requires review',
      403,
      { subject_name: subjectName, match_score: score, screening_id: screeningId }
    ),

  reportNotFound: (reportId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.REPORT_NOT_FOUND,
      `Report ${reportId} not found`,
      404,
      { report_id: reportId }
    ),

  // ---------------------------------------------------------------------------
  // Cards
  // ---------------------------------------------------------------------------

  cardNotFound: (cardId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.CARD_NOT_FOUND,
      `Card ${cardId} not found`,
      404,
      { card_id: cardId }
    ),

  cardNotActive: (cardId: string, status: string) =>
    new FauxBankAPIError(
      ERROR_CODES.CARD_NOT_ACTIVE,
      `Card is ${status.toLowerCase()} and cannot be used`,
      403,
      { card_id: cardId, status }
    ),

  cardExpired: (cardId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.CARD_EXPIRED,
      'Card has expired',
      403,
      { card_id: cardId }
    ),

  cardLimitExceeded: (cardId: string, limitType: string, limit: number, attempted: number) =>
    new FauxBankAPIError(
      ERROR_CODES.CARD_LIMIT_EXCEEDED,
      `Card ${limitType} limit exceeded`,
      422,
      { card_id: cardId, limit_type: limitType, limit, attempted }
    ),

  // ---------------------------------------------------------------------------
  // External transfers
  // ---------------------------------------------------------------------------

  transferNotFound: (transferId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.TRANSFER_NOT_FOUND,
      `Transfer ${transferId} not found`,
      404,
      { transfer_id: transferId }
    ),

  invalidRoutingNumber: (routingNumber: string) =>
    new FauxBankAPIError(
      ERROR_CODES.INVALID_ROUTING_NUMBER,
      'Routing number failed checksum validation',
      400,
      { routing_number: routingNumber }
    ),

  sameDayLimitExceeded: (limit: number, attempted: number) =>
    new FauxBankAPIError(
      ERROR_CODES.SAME_DAY_LIMIT_EXCEEDED,
      'Amount exceeds the Same Day ACH per-transaction limit',
      422,
      { limit, attempted }
    ),

  transferNotCancelable: (transferId: string, status: string) =>
    new FauxBankAPIError(
      ERROR_CODES.TRANSFER_NOT_CANCELABLE,
      `Cannot cancel a transfer in ${status} status`,
      409,
      { transfer_id: transferId, status }
    ),

  screeningRequired: (transferId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.SCREENING_REQUIRED,
      'Transfer must clear sanctions screening before it can be released',
      403,
      { transfer_id: transferId }
    ),

  transferFinal: (transferId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.TRANSFER_FINAL,
      'Settled wires are final and cannot be reversed; request a recall instead',
      409,
      { transfer_id: transferId }
    ),

  returnWindowExpired: (transferId: string, deadline: string) =>
    new FauxBankAPIError(
      ERROR_CODES.RETURN_WINDOW_EXPIRED,
      'The return window for this entry has closed',
      422,
      { transfer_id: transferId, return_deadline: deadline }
    ),

  // ---------------------------------------------------------------------------
  // Lending
  // ---------------------------------------------------------------------------

  loanNotFound: (loanId: string) =>
    new FauxBankAPIError(
      ERROR_CODES.LOAN_NOT_FOUND,
      `Loan ${loanId} not found`,
      404,
      { loan_id: loanId }
    ),

  loanNotActive: (loanId: string, status: string) =>
    new FauxBankAPIError(
      ERROR_CODES.LOAN_NOT_ACTIVE,
      `Loan is ${status.toLowerCase()} and cannot be serviced`,
      409,
      { loan_id: loanId, status }
    ),

  invalidLoanTerms: (reason: string) =>
    new FauxBankAPIError(
      ERROR_CODES.INVALID_LOAN_TERMS,
      `Invalid loan terms: ${reason}`,
      400
    ),

  paymentExceedsPayoff: (loanId: string, payoff: number, attempted: number) =>
    new FauxBankAPIError(
      ERROR_CODES.PAYMENT_EXCEEDS_PAYOFF,
      'Payment exceeds the outstanding payoff amount',
      422,
      { loan_id: loanId, payoff, attempted }
    ),

  // ---------------------------------------------------------------------------
  // Operations
  // ---------------------------------------------------------------------------

  jobAlreadyRun: (jobName: string, businessDate: string) =>
    new FauxBankAPIError(
      ERROR_CODES.JOB_ALREADY_RUN,
      `${jobName} has already completed for ${businessDate}`,
      409,
      { job_name: jobName, business_date: businessDate }
    ),

  conflict: (message: string = 'The record changed while this request was in progress; try again') =>
    new FauxBankAPIError(ERROR_CODES.CONFLICT, message, 409),
};

/**
 * Error response helper for Hono
 */
export function errorResponse(c: Context, error: FauxBankAPIError) {
  return c.json(error.toJSON(), error.statusCode as 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503);
}

/**
 * Handle unknown errors and convert to FauxBankAPIError
 */
export function handleError(error: unknown): FauxBankAPIError {
  if (error instanceof FauxBankAPIError) {
    return error;
  }

  // Raised by the framework for requests it cannot read, such as malformed JSON
  if (error instanceof HTTPException && error.status < 500) {
    return Errors.validationError({ request: [error.message] });
  }

  if (error instanceof Error) {
    console.error('Unexpected error:', error);
    // The message may quote SQL or data, so it goes to the log and not the caller.
    return Errors.internalError();
  }

  console.error('Unknown error:', error);
  return Errors.internalError();
}
