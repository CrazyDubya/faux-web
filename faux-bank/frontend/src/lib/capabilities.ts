import type { AgentType } from '@/types'

/** Everything an agent can ask for. The bank grants what its type allows. */
export const ALL_CAPABILITIES = [
  'ACCOUNT_READ', 'ACCOUNT_WRITE', 'BALANCE_READ', 'TRANSACTION_READ', 'PAYMENT_INITIATE',
  'MERCHANT_PROCESSING', 'WIRE_ORIGINATE', 'COMPLIANCE_READ', 'COMPLIANCE_WRITE',
  'CUSTOMER_READ', 'CUSTOMER_WRITE', 'CARD_READ', 'CARD_ISSUE', 'CARD_MANAGE',
  'ACH_ORIGINATE', 'TRANSFER_READ', 'LOAN_READ', 'LOAN_ORIGINATE', 'LOAN_SERVICE',
  'FX_READ', 'FX_TRADE', 'RATE_MANAGE', 'REGULATORY_READ', 'REGULATORY_FILE',
  'SANCTIONS_SCREEN', 'STATEMENT_READ', 'JOB_RUN',
]

export const AGENT_TYPES: Record<AgentType, string> = {
  ECOMMERCE_MERCHANT: 'E-commerce merchant',
  CUSTOMER_SERVICE: 'Customer service',
  TREASURY_MANAGEMENT: 'Treasury management',
  ANALYTICS: 'Analytics',
  COMPLIANCE: 'Compliance',
  ADMIN: 'Admin',
}
