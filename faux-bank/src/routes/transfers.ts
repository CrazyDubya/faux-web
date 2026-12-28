import { Context, Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import { z } from 'zod';
import {
  AchBatchStatus,
  AchDirection,
  AchTransferStatus,
  CreateAchTransferRequest,
  CreateWireTransferRequest,
  RecallWireRequest,
  RejectWireRequest,
  ReturnAchTransferRequest,
  WireStatus,
} from '../types';
import { accountScope } from '../services/account-scope';
import { createTransferService } from '../services/transfers';
import { requireCapability } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { assertAccountAccess, assertTransactionType, withMovementLimits, Env } from './helpers';

const transfers = new Hono<{ Bindings: Env }>();
transfers.onError((error, c) => errorResponse(c, handleError(error)));

async function loadAch(c: Context, transferId: string) {
  const transfer = await createTransferService(c.env.DB).getAchTransfer(transferId);
  if (!transfer) throw Errors.transferNotFound(transferId);
  assertAccountAccess(c, transfer.account_id);
  return transfer;
}

async function loadWire(c: Context, wireId: string) {
  const wire = await createTransferService(c.env.DB).getWireTransfer(wireId);
  if (!wire) throw Errors.transferNotFound(wireId);
  assertAccountAccess(c, wire.account_id);
  return wire;
}

const limit = z.coerce.number().int().min(1).max(200).default(50);

/** POST /transfers/ach - Originate an ACH credit or debit */
transfers.post(
  '/ach',
  requireCapability('ACH_ORIGINATE'),
  zValidator('json', CreateAchTransferRequest),
  async (c) => {
    const request = c.req.valid('json');
    assertAccountAccess(c, request.account_id);
    const service = createTransferService(c.env.DB);
    const type = request.direction === 'CREDIT' ? 'ACH_CREDIT' : 'ACH_DEBIT';
    return c.json(await withMovementLimits(c, type, request.amount.value, () =>
        service.createAchTransfer(request, c.get('agentId'))
      ), 201);
  }
);

/** GET /transfers/ach - List ACH transfers */
transfers.get(
  '/ach',
  requireCapability('TRANSFER_READ'),
  zValidator(
    'query',
    z.object({
      account_id: z.string().optional(),
      status: AchTransferStatus.optional(),
      direction: AchDirection.optional(),
      limit,
    })
  ),
  async (c) => {
    const found = await createTransferService(c.env.DB).listAchTransfers({
      ...c.req.valid('query'),
      scope: accountScope(c.get('agent')),
    });
    return c.json({ transfers: found });
  }
);

/** GET /transfers/ach/batches - List ACH batches */
transfers.get(
  '/ach/batches',
  requireCapability('TRANSFER_READ'),
  zValidator('query', z.object({ status: AchBatchStatus.optional(), limit })),
  async (c) =>
    c.json({ batches: await createTransferService(c.env.DB).listBatches(c.req.valid('query')) })
);

/** GET /transfers/ach/:transferId - Get an ACH transfer */
transfers.get('/ach/:transferId', requireCapability('TRANSFER_READ'), async (c) =>
  c.json(await loadAch(c, c.req.param('transferId')))
);

/** POST /transfers/ach/:transferId/cancel - Cancel before submission */
transfers.post('/ach/:transferId/cancel', requireCapability('ACH_ORIGINATE'), async (c) => {
  const transfer = await loadAch(c, c.req.param('transferId'));
  return c.json(await createTransferService(c.env.DB).cancelAchTransfer(transfer.id));
});

/** POST /transfers/ach/:transferId/return - Simulate a return by the other bank */
transfers.post(
  '/ach/:transferId/return',
  requireCapability('ACH_ORIGINATE'),
  zValidator('json', ReturnAchTransferRequest),
  async (c) => {
    const transfer = await loadAch(c, c.req.param('transferId'));
    assertTransactionType(c, 'ACH_RETURN');
    const service = createTransferService(c.env.DB);
    return c.json(
      await service.returnAchTransfer(transfer.id, c.req.valid('json'), c.get('agentId'))
    );
  }
);

/** POST /transfers/wire - Originate a wire. Held for review on a possible match. */
transfers.post(
  '/wire',
  requireCapability('WIRE_ORIGINATE'),
  zValidator('json', CreateWireTransferRequest),
  async (c) => {
    const request = c.req.valid('json');
    assertAccountAccess(c, request.account_id);
    const service = createTransferService(c.env.DB);
    const wire = await withMovementLimits(c, 'WIRE_OUT', request.amount.value, () =>
        service.createWireTransfer(request, c.get('agentId'))
      );
    return c.json(wire, wire.status === 'SCREENING' ? 202 : 201);
  }
);

/** GET /transfers/wire - List wires */
transfers.get(
  '/wire',
  requireCapability('TRANSFER_READ'),
  zValidator(
    'query',
    z.object({ account_id: z.string().optional(), status: WireStatus.optional(), limit })
  ),
  async (c) => {
    const found = await createTransferService(c.env.DB).listWireTransfers({
      ...c.req.valid('query'),
      scope: accountScope(c.get('agent')),
    });
    return c.json({ transfers: found });
  }
);

/** GET /transfers/wire/:wireId - Get a wire */
transfers.get('/wire/:wireId', requireCapability('TRANSFER_READ'), async (c) =>
  c.json(await loadWire(c, c.req.param('wireId')))
);

/** POST /transfers/wire/:wireId/release - Release once screening is cleared */
transfers.post('/wire/:wireId/release', requireCapability('WIRE_ORIGINATE'), async (c) => {
  const wire = await loadWire(c, c.req.param('wireId'));
  const release = () =>
    createTransferService(c.env.DB).releaseWire(wire.id, c.get('agentId'));
  // One held for screening counted toward the limits when it was requested. One
  // left pending by a network failure was given back, so it counts now.
  if (wire.status === 'PENDING') {
    return c.json(await withMovementLimits(c, 'WIRE_OUT', wire.amount.value, release));
  }
  assertTransactionType(c, 'WIRE_OUT');
  return c.json(await release());
});

/** POST /transfers/wire/:wireId/reject - Refuse a held wire */
transfers.post(
  '/wire/:wireId/reject',
  requireCapability('COMPLIANCE_WRITE'),
  zValidator('json', RejectWireRequest),
  async (c) => {
    const wire = await loadWire(c, c.req.param('wireId'));
    const service = createTransferService(c.env.DB);
    return c.json(await service.rejectWire(wire.id, c.req.valid('json').reason));
  }
);

/** POST /transfers/wire/:wireId/recall - Recall a settled wire */
transfers.post(
  '/wire/:wireId/recall',
  requireCapability('WIRE_ORIGINATE'),
  zValidator('json', RecallWireRequest),
  async (c) => {
    const wire = await loadWire(c, c.req.param('wireId'));
    assertTransactionType(c, 'WIRE_RETURN');
    const service = createTransferService(c.env.DB);
    return c.json(await service.recallWire(wire.id, c.req.valid('json'), c.get('agentId')));
  }
);

export { transfers };
