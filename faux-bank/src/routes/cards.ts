import { Context, Hono } from 'hono';
import { zValidator } from '../middleware/validate';
import { z } from 'zod';
import {
  ActivateCardRequest,
  BlockCardRequest,
  Card,
  CardStatus,
  IssueCardRequest,
  ReplaceCardRequest,
  SetCardPinRequest,
  UpdateCardControlsRequest,
} from '../types';
import { accountScope } from '../services/account-scope';
import { createCardService } from '../services/cards';
import { requireCapability } from '../middleware/auth';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { assertAccountAccess, Env } from './helpers';

const cards = new Hono<{ Bindings: Env }>();
cards.onError((error, c) => errorResponse(c, handleError(error)));

/** Load a card, enforcing the agent's account scope. */
async function loadCard(c: Context, cardId: string): Promise<Card> {
  const card = await createCardService(c.env.DB).getCard(cardId);
  if (!card) throw Errors.cardNotFound(cardId);
  assertAccountAccess(c, card.account_id);
  return card;
}

/** POST /cards - Issue a card. The PAN and CVV appear only in this response. */
cards.post(
  '/',
  requireCapability('CARD_ISSUE'),
  zValidator('json', IssueCardRequest),
  async (c) => {
    const request = c.req.valid('json');
    assertAccountAccess(c, request.account_id);
    return c.json(await createCardService(c.env.DB).issueCard(request, c.get('agentId')), 201);
  }
);

const ListCardsQuery = z.object({
  account_id: z.string().optional(),
  customer_id: z.string().optional(),
  status: CardStatus.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** GET /cards - List cards */
cards.get(
  '/',
  requireCapability('CARD_READ'),
  zValidator('query', ListCardsQuery),
  async (c) => {
    const found = await createCardService(c.env.DB).listCards({
      ...c.req.valid('query'),
      scope: accountScope(c.get('agent')),
    });
    return c.json({ cards: found });
  }
);

/** GET /cards/:cardId - Get a card */
cards.get('/:cardId', requireCapability('CARD_READ'), async (c) =>
  c.json(await loadCard(c, c.req.param('cardId')))
);

/** GET /cards/:cardId/spend - Spend against the card's rolling limits */
cards.get('/:cardId/spend', requireCapability('CARD_READ'), async (c) => {
  const card = await loadCard(c, c.req.param('cardId'));
  return c.json(await createCardService(c.env.DB).getSpendSnapshot(card.id));
});

/** POST /cards/:cardId/activate - Activate a physical card */
cards.post(
  '/:cardId/activate',
  requireCapability('CARD_MANAGE'),
  zValidator('json', ActivateCardRequest),
  async (c) => {
    const card = await loadCard(c, c.req.param('cardId'));
    const service = createCardService(c.env.DB);
    return c.json(await service.activateCard(card.id, c.req.valid('json'), c.get('agentId')));
  }
);

/** POST /cards/:cardId/pin - Set the PIN */
cards.post(
  '/:cardId/pin',
  requireCapability('CARD_MANAGE'),
  zValidator('json', SetCardPinRequest),
  async (c) => {
    const card = await loadCard(c, c.req.param('cardId'));
    const service = createCardService(c.env.DB);
    return c.json(await service.setPin(card.id, c.req.valid('json'), c.get('agentId')));
  }
);

/** POST /cards/:cardId/block - Suspend or permanently close a card */
cards.post(
  '/:cardId/block',
  requireCapability('CARD_MANAGE'),
  zValidator('json', BlockCardRequest),
  async (c) => {
    const card = await loadCard(c, c.req.param('cardId'));
    const service = createCardService(c.env.DB);
    return c.json(await service.blockCard(card.id, c.req.valid('json'), c.get('agentId')));
  }
);

/** POST /cards/:cardId/unblock - Lift a suspension */
cards.post('/:cardId/unblock', requireCapability('CARD_MANAGE'), async (c) => {
  const card = await loadCard(c, c.req.param('cardId'));
  return c.json(await createCardService(c.env.DB).unblockCard(card.id, c.get('agentId')));
});

/** POST /cards/:cardId/replace - Close a card and issue its replacement */
cards.post(
  '/:cardId/replace',
  requireCapability('CARD_ISSUE'),
  zValidator('json', ReplaceCardRequest),
  async (c) => {
    const card = await loadCard(c, c.req.param('cardId'));
    const service = createCardService(c.env.DB);
    return c.json(
      await service.replaceCard(card.id, c.req.valid('json'), c.get('agentId')),
      201
    );
  }
);

/** PATCH /cards/:cardId/controls - Update spend controls */
cards.patch(
  '/:cardId/controls',
  requireCapability('CARD_MANAGE'),
  zValidator('json', UpdateCardControlsRequest),
  async (c) => {
    const card = await loadCard(c, c.req.param('cardId'));
    const service = createCardService(c.env.DB);
    return c.json(await service.updateControls(card.id, c.req.valid('json'), c.get('agentId')));
  }
);

export { cards };
