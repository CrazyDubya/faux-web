import { Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import { z } from 'zod';
import {
  AddBeneficialOwnerRequest,
  CipStatus,
  CompleteCipRequest,
  CreateCustomerRequest,
  CustomerStatus,
  CustomerType,
  RiskRating,
  SetRiskRatingRequest,
  UpdateCustomerRequest,
} from '../types';
import { createCustomerService } from '../services/customers';
import { requireCapability } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { customerScope } from '../services/account-scope';
import { assertCustomerAccess, Env } from './helpers';

const customers = new Hono<{ Bindings: Env }>();
customers.onError((error, c) => errorResponse(c, handleError(error)));

customers.use('/:customerId/*', async (c, next) => {
  await assertCustomerAccess(c, c.req.param('customerId'));
  return next();
});

const ListCustomersQuery = z.object({
  q: z.string().max(64).optional(),
  type: CustomerType.optional(),
  status: CustomerStatus.optional(),
  risk_rating: RiskRating.optional(),
  cip_status: CipStatus.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

/** POST /customers - Onboard a customer (screens against the sanctions list) */
customers.post(
  '/',
  requireCapability('CUSTOMER_WRITE'),
  zValidator('json', CreateCustomerRequest),
  async (c) => {
    const service = createCustomerService(c.env.DB);
    return c.json(await service.createCustomer(c.req.valid('json'), c.get('agentId')), 201);
  }
);

/** GET /customers - List customers */
customers.get(
  '/',
  requireCapability('CUSTOMER_READ'),
  zValidator('query', ListCustomersQuery),
  async (c) =>
    c.json(
      await createCustomerService(c.env.DB).listCustomers({
        ...c.req.valid('query'),
        scope: customerScope(c.get('agent')),
      })
    )
);

/** GET /customers/:customerId - Get a customer profile */
customers.get('/:customerId', requireCapability('CUSTOMER_READ'), async (c) => {
  const customerId = c.req.param('customerId');
  const customer = await createCustomerService(c.env.DB).getCustomer(customerId);
  if (!customer) throw Errors.customerNotFound(customerId);
  return c.json(customer);
});

/** PATCH /customers/:customerId - Update contact details and status */
customers.patch(
  '/:customerId',
  requireCapability('CUSTOMER_WRITE'),
  zValidator('json', UpdateCustomerRequest),
  async (c) => {
    const service = createCustomerService(c.env.DB);
    return c.json(await service.updateCustomer(c.req.param('customerId'), c.req.valid('json'), c.get('agentId')));
  }
);

/** POST /customers/:customerId/cip - Record the outcome of identity verification */
customers.post(
  '/:customerId/cip',
  requireCapability('COMPLIANCE_WRITE'),
  zValidator('json', CompleteCipRequest),
  async (c) => {
    const service = createCustomerService(c.env.DB);
    return c.json(
      await service.completeCip(c.req.param('customerId'), c.req.valid('json'), c.get('agentId'))
    );
  }
);

/** POST /customers/:customerId/risk-rating - Set the AML risk rating */
customers.post(
  '/:customerId/risk-rating',
  requireCapability('COMPLIANCE_WRITE'),
  zValidator('json', SetRiskRatingRequest),
  async (c) => {
    const service = createCustomerService(c.env.DB);
    return c.json(
      await service.setRiskRating(c.req.param('customerId'), c.req.valid('json'), c.get('agentId'))
    );
  }
);

/** GET /customers/:customerId/beneficial-owners - Owners and CDD completeness */
customers.get(
  '/:customerId/beneficial-owners',
  requireCapability('CUSTOMER_READ'),
  async (c) => {
    const service = createCustomerService(c.env.DB);
    const customerId = c.req.param('customerId');
    return c.json({
      check: await service.checkBeneficialOwnership(customerId),
      owners: await service.listBeneficialOwners(customerId),
    });
  }
);

/** POST /customers/:customerId/beneficial-owners - Disclose an owner */
customers.post(
  '/:customerId/beneficial-owners',
  requireCapability('CUSTOMER_WRITE'),
  zValidator('json', AddBeneficialOwnerRequest),
  async (c) => {
    const service = createCustomerService(c.env.DB);
    return c.json(
      await service.addBeneficialOwner(c.req.param('customerId'), c.req.valid('json'), c.get('agentId')),
      201
    );
  }
);

/** POST /customers/:customerId/beneficial-owners/:ownerId/verify - Verify an owner */
customers.post(
  '/:customerId/beneficial-owners/:ownerId/verify',
  requireCapability('COMPLIANCE_WRITE'),
  async (c) => {
    const service = createCustomerService(c.env.DB);
    return c.json(
      await service.verifyBeneficialOwner(c.req.param('customerId'), c.req.param('ownerId'))
    );
  }
);

/** DELETE /customers/:customerId/beneficial-owners/:ownerId - Remove an owner */
customers.delete(
  '/:customerId/beneficial-owners/:ownerId',
  requireCapability('CUSTOMER_WRITE'),
  async (c) => {
    const service = createCustomerService(c.env.DB);
    await service.removeBeneficialOwner(c.req.param('customerId'), c.req.param('ownerId'));
    return c.json({ success: true });
  }
);

export { customers };
