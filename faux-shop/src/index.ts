// Nano Banana Print Shop - Main Entry Point
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Env } from './types';
import { Logger } from './observability/logger';
import { authenticate, isOperator, registerCustomer, reissueToken } from './auth';
import { ConversationRouter } from './router/conversation-router';
import { DEFAULT_PRICING_CONFIG, type PricingConfig } from './types/pricing';
import { z } from 'zod';

const ConversationBody = z.object({
  sessionId: z.string().max(64).optional(),
  /** Not needed: the token says who is asking. If given, it has to agree. */
  customerId: z.string().optional(),
  message: z.string().min(1),
  workflow: z.enum(['generation', 'customer_service', 'checkout', 'browsing']).optional(),
});

const app = new Hono<{ Bindings: Env }>();

// CORS middleware
app.use('*', cors());

// Request logging middleware
app.use('*', async (c, next) => {
  const logger = new Logger();
  const start = Date.now();

  logger.requestStart(c.req.method, c.req.path);

  // Store logger in context for handlers
  c.set('logger' as never, logger as never);

  await next();

  const duration = Date.now() - start;
  logger.requestEnd(c.res.status, duration);
});

// Health check
app.get('/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'nano-banana-printshop',
    version: '0.1.0',
    timestamp: new Date().toISOString(),
  });
});

const signInRequired = { error: 'Sign in first: send a customer token as a Bearer token' };

// Become a customer. The token is shown only in this response.
app.post('/api/customers', async (c) => c.json(await registerCustomer(c.env.DB), 201));

// Give a customer a new token, for one who lost theirs (operators only)
app.post('/api/customers/:customerId/token', async (c) => {
  if (!(await isOperator(c))) return c.json({ error: 'Operators only' }, 403);
  const customerId = c.req.param('customerId');
  const token = await reissueToken(c.env.DB, customerId);
  return token ? c.json({ customerId, token }) : c.json({ error: 'Customer not found' }, 404);
});

// Main conversation endpoint
app.post('/api/conversation', async (c) => {
  const logger = c.get('logger' as never) as Logger;

  try {
    const customerId = await authenticate(c);
    if (!customerId) return c.json(signInRequired, 401);

    const parsed = ConversationBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue.path.join('.');
      return c.json({ error: field ? `${field}: ${issue.message}` : 'Expected a JSON object' }, 400);
    }

    if (parsed.data.customerId && parsed.data.customerId !== customerId) {
      return c.json({ error: 'That is not your customer ID' }, 403);
    }

    // Process conversation
    const router = new ConversationRouter(c.env, logger);
    const response = await router.process({ ...parsed.data, customerId });

    return c.json(response);
  } catch (error) {
    logger.error('Conversation processing failed', {
      error: error instanceof Error ? error.message : String(error),
    });

    return c.json(
      {
        error: 'Internal server error',
        requestId: logger.getRequestId(),
      },
      500
    );
  }
});

// Get session info
app.get('/api/session/:sessionId', async (c) => {
  const sessionId = c.req.param('sessionId');

  try {
    const customerId = await authenticate(c);
    if (!customerId) return c.json(signInRequired, 401);

    const result = await c.env.DB
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .bind(sessionId)
      .first();

    // Someone else's session is not told apart from one that does not exist
    if (!result || result.customer_id !== customerId) {
      return c.json({ error: 'Session not found' }, 404);
    }

    return c.json({
      id: result.id,
      customerId: result.customer_id,
      status: result.status,
      turnCount: result.turn_count,
      createdAt: result.created_at,
      lastActivity: result.last_activity,
    });
  } catch (error) {
    return c.json({ error: 'Failed to fetch session' }, 500);
  }
});

// Get current pricing (read-only)
app.get('/api/pricing', async (c) => {
  try {
    const config =
      (await c.env.PRICING_CACHE.get<PricingConfig>('pricing:config:current', 'json')) ??
      DEFAULT_PRICING_CONFIG;

    // The rest of the configuration, such as costs and discount codes, is private.
    return c.json({
      products: Object.fromEntries(
        Object.entries(config.basePrices).map(([id, product]) => [
          id,
          { name: product.displayName, price: product.basePrice },
        ])
      ),
      tiers: Object.fromEntries(
        Object.entries(config.tierBenefits).map(([tier, benefit]) => [
          tier,
          { discount: benefit.discountPercent, freeShippingAt: benefit.freeShippingThreshold },
        ])
      ),
    });
  } catch (error) {
    return c.json({ error: 'Failed to fetch pricing' }, 500);
  }
});

// Get active promotions (read-only)
app.get('/api/promotions', async (c) => {
  try {
    const cached = await c.env.PRICING_CACHE.get('pricing:config:current', 'json') as {
      activePromotions?: Array<{
        id: string;
        name: string;
        description: string;
        validUntil: string;
        active: boolean;
      }>;
    } | null;

    if (cached?.activePromotions) {
      const now = new Date().toISOString();
      const active = cached.activePromotions.filter(
        (p) => p.active && p.validUntil > now
      );

      return c.json({
        promotions: active.map((p) => ({
          name: p.name,
          description: p.description,
          validUntil: p.validUntil,
        })),
      });
    }

    return c.json({ promotions: [] });
  } catch (error) {
    return c.json({ error: 'Failed to fetch promotions' }, 500);
  }
});

// Customer info endpoint
app.get('/api/customer/:customerId', async (c) => {
  const customerId = c.req.param('customerId');

  try {
    const signedIn = await authenticate(c);
    if (!signedIn) return c.json(signInRequired, 401);
    if (signedIn !== customerId) return c.json({ error: 'Customer not found' }, 404);

    const result = await c.env.DB
      .prepare('SELECT * FROM customers WHERE id = ?')
      .bind(customerId)
      .first();

    if (!result) {
      return c.json({ error: 'Customer not found' }, 404);
    }

    return c.json({
      id: result.id,
      tier: result.tier,
      standing: result.standing,
      totalOrders: result.total_orders,
      memberSince: result.created_at,
    });
  } catch (error) {
    return c.json({ error: 'Failed to fetch customer' }, 500);
  }
});

// Error handler
app.onError((err, c) => {
  console.error('Unhandled error:', err);
  return c.json(
    {
      error: 'Internal server error',
      message: c.env.ENVIRONMENT === 'development' ? err.message : undefined,
    },
    500
  );
});

// 404 handler
app.notFound((c) => {
  return c.json({ error: 'Not found' }, 404);
});

export default app;
