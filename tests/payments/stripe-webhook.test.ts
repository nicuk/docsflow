import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Drives the webhook route with events signed the way Stripe signs them. Only
 * two things are faked: the call that looks a subscription up, and the database.
 * No request leaves the machine.
 */

const signature = vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = 'placeholder';
  process.env.STRIPE_WEBHOOK_SECRET = 'placeholder-signing-secret';
  process.env.STRIPE_PROFESSIONAL_PRICE_ID = 'price_pro';
  return { current: null as string | null };
});
const db = vi.hoisted(() => ({ current: null as any }));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (name: string) => (name === 'stripe-signature' ? signature.current : null) }),
}));
vi.mock('@supabase/ssr', () => ({ createServerClient: () => db.current }));

import { stripe, createCheckoutSession } from '@/lib/stripe-client';
import { POST } from '@/app/api/stripe/webhooks/route';

const TENANT = 'tenant-1';
const START = 1_800_000_000;
const END = START + 30 * 24 * 60 * 60;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/** In-memory `tenants` and `subscriptions`, with the rules in "migrations/Schema implemented.md". */
function fakeDatabase() {
  const tables: Record<string, any[]> = { tenants: [{ id: TENANT, plan_type: 'starter' }], subscriptions: [] };
  const failing = new Set<string>();

  const broken = (table: string, row: any) => {
    if (failing.has(table)) return { message: 'database unavailable' };
    if (table !== 'subscriptions') return null;
    if (!['monthly', 'yearly', 'lifetime'].includes(row.billing_cycle)) return { message: 'billing_cycle check' };
    if (!['active', 'canceled', 'past_due', 'trialing'].includes(row.status)) return { message: 'status check' };
    return null;
  };

  const from = (table: string) => ({
    update: (values: any) => ({
      eq: async (column: string, value: unknown) => {
        if (failing.has(table)) return { error: { message: 'database unavailable' } };
        for (const row of tables[table].filter((r) => r[column] === value)) {
          const error = broken(table, { ...row, ...values });
          if (error) return { error };
          Object.assign(row, values);
        }
        return { error: null };
      },
    }),
    upsert: async (row: any, options?: { onConflict?: string }) => {
      const error = broken(table, row);
      if (error) return { error };
      const same = tables[table].find((r) => r.stripe_subscription_id === row.stripe_subscription_id);
      if (!same) tables[table].push({ ...row });
      else if (options?.onConflict === 'stripe_subscription_id') Object.assign(same, row);
      else return { error: { message: 'duplicate key: stripe_subscription_id' } };
      return { error: null };
    },
  });

  return { from, tables, failing };
}

/** A subscription as Stripe sends it today; `old` puts the dates where they were before 2025-03-31. */
function subscription(overrides: any = {}, { old = false, interval = 'month' } = {}) {
  const dates = { current_period_start: START, current_period_end: END };
  return {
    id: 'sub_1',
    object: 'subscription',
    customer: 'cus_1',
    status: 'active',
    ...(old ? dates : {}),
    items: {
      data: [
        {
          id: 'si_1',
          ...(old ? {} : dates),
          price: { id: 'price_pro', unit_amount: 9900, currency: 'usd', recurring: { interval } },
        },
      ],
    },
    ...overrides,
  };
}

const invoice = (old = false) => ({
  id: 'in_1',
  object: 'invoice',
  // An invoice's own period is the one that just ended, not the one being paid for.
  period_start: START - 1000,
  period_end: START,
  ...(old
    ? { subscription: 'sub_1' }
    : { parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } } }),
});

const checkout = { id: 'cs_1', object: 'checkout.session', subscription: 'sub_1', metadata: { tenantId: TENANT } };

async function send(type: string, object: unknown) {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
  signature.current = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: process.env.STRIPE_WEBHOOK_SECRET!,
  });
  return POST(new NextRequest('https://docsflow.app/api/stripe/webhooks', { method: 'POST', body: payload }));
}

/** What Stripe answers when asked for the subscription. */
const stripeHas = (sub: any) =>
  vi.spyOn(stripe.subscriptions, 'retrieve').mockImplementation((async () => sub) as any);

const saved = () => db.current.tables.subscriptions;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.current = fakeDatabase();
  stripeHas(subscription());
});

describe('after a checkout', () => {
  it.each([
    ['today', false],
    ['before March 2025', true],
  ])('saves the subscription, with the dates where Stripe put them %s', async (_when, old) => {
    stripeHas(subscription({}, { old }));
    expect((await send('checkout.session.completed', checkout)).status).toBe(200);
    expect(saved()).toEqual([
      expect.objectContaining({
        tenant_id: TENANT,
        stripe_subscription_id: 'sub_1',
        stripe_customer_id: 'cus_1',
        plan_name: 'professional',
        status: 'active',
        billing_cycle: 'monthly',
        price_cents: 9900,
        current_period_start: iso(START),
        current_period_end: iso(END),
      }),
    ]);
    expect(db.current.tables.tenants[0]).toMatchObject({ plan_type: 'professional', subscription_status: 'active' });
  });

  it('saves a yearly plan as yearly', async () => {
    stripeHas(subscription({}, { interval: 'year' }));
    await send('checkout.session.completed', checkout);
    expect(saved()[0].billing_cycle).toBe('yearly');
  });

  it('updates the same record when Stripe sends the event twice', async () => {
    await send('checkout.session.completed', checkout);
    stripeHas(subscription({ status: 'past_due' }));
    expect((await send('checkout.session.completed', checkout)).status).toBe(200);
    expect(saved()).toHaveLength(1);
    expect(saved()[0].status).toBe('past_due');
  });

  it.each(['tenants', 'subscriptions'])('asks Stripe to send it again when %s cannot be written', async (table) => {
    db.current.failing.add(table);
    expect((await send('checkout.session.completed', checkout)).status).toBe(500);
    expect(console.error).toHaveBeenCalled();
  });

  it('a retry for a subscription since canceled does not replace the plan bought after it', async () => {
    db.current.failing.add('subscriptions');
    expect((await send('checkout.session.completed', checkout)).status).toBe(500);
    db.current.failing.clear();
    db.current.tables.tenants[0].plan_type = 'enterprise';

    stripeHas(subscription({ status: 'canceled' }));
    expect((await send('checkout.session.completed', checkout)).status).toBe(200);
    expect(saved()[0].status).toBe('canceled');
    expect(db.current.tables.tenants[0].plan_type).toBe('enterprise');
  });

  it('ignores a checkout that is not for a workspace subscription', async () => {
    expect((await send('checkout.session.completed', { ...checkout, metadata: {} })).status).toBe(200);
    expect((await send('checkout.session.completed', { ...checkout, subscription: null })).status).toBe(200);
    expect(saved()).toEqual([]);
  });
});

describe('after a renewal', () => {
  beforeEach(async () => {
    await send('checkout.session.completed', checkout);
    Object.assign(saved()[0], { status: 'past_due', current_period_start: iso(1), current_period_end: iso(2) });
  });

  it.each([
    ['today', false],
    ['before March 2025', true],
  ])('a paid invoice, in the shape Stripe used %s, moves the record to the period paid for', async (_when, old) => {
    stripeHas(subscription({}, { old }));
    expect((await send('invoice.payment_succeeded', invoice(old))).status).toBe(200);
    expect(saved()[0]).toMatchObject({
      status: 'active',
      current_period_start: iso(START),
      current_period_end: iso(END),
    });
  });

  it.each([
    ['past_due', 'past_due'],
    ['unpaid', 'past_due'],
    ['incomplete', 'past_due'],
  ])('a failed invoice on a subscription that is %s is saved as %s', async (status, expected) => {
    saved()[0].status = 'active';
    stripeHas(subscription({ status }));
    expect((await send('invoice.payment_failed', invoice())).status).toBe(200);
    expect(saved()[0].status).toBe(expected);
  });

  it('a late "failed" notice does not undo a payment that has since gone through', async () => {
    stripeHas(subscription({ status: 'active' }));
    await send('invoice.payment_failed', invoice());
    expect(saved()[0].status).toBe('active');
  });

  it('ignores an invoice that is not for a subscription', async () => {
    const lookup = stripeHas(subscription());
    lookup.mockClear(); // the checkout above looked it up once
    expect((await send('invoice.payment_succeeded', { id: 'in_2', object: 'invoice', parent: null })).status).toBe(200);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('a changed subscription updates the status and dates', async () => {
    const changed = subscription({ status: 'trialing' });
    stripeHas(changed);
    expect((await send('customer.subscription.updated', changed)).status).toBe(200);
    expect(saved()[0]).toMatchObject({ status: 'trialing', current_period_end: iso(END) });
  });

  it('a retried update does not bring back a subscription canceled since', async () => {
    db.current.failing.add('subscriptions');
    expect((await send('customer.subscription.updated', subscription())).status).toBe(500);
    db.current.failing.clear();
    await send('customer.subscription.deleted', subscription({ status: 'canceled' }));

    stripeHas(subscription({ status: 'canceled' }));
    expect((await send('customer.subscription.updated', subscription())).status).toBe(200);
    expect(saved()[0].status).toBe('canceled');
  });

  it('a canceled subscription is marked canceled', async () => {
    expect((await send('customer.subscription.deleted', subscription({ status: 'canceled' }))).status).toBe(200);
    expect(saved()[0].status).toBe('canceled');
  });

  it.each([
    ['invoice.payment_succeeded', invoice()],
    ['customer.subscription.updated', subscription()],
    ['customer.subscription.deleted', subscription()],
  ])('asks Stripe to send %s again when it cannot be saved', async (type, object) => {
    db.current.failing.add('subscriptions');
    expect((await send(type, object)).status).toBe(500);
  });
});

it('rejects an event that Stripe did not sign', async () => {
  signature.current = 't=1,v1=forged';
  const forged = new NextRequest('https://docsflow.app/api/stripe/webhooks', {
    method: 'POST',
    body: JSON.stringify({ type: 'checkout.session.completed', data: { object: checkout } }),
  });
  expect((await POST(forged)).status).toBe(400);
  expect(saved()).toEqual([]);
});

it('offers cards only at checkout, and ties the subscription to the workspace', async () => {
  const create = vi.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue({ id: 'cs_1' } as any);
  await createCheckoutSession({
    priceId: 'price_pro',
    tenantId: TENANT,
    userEmail: 'buyer@example.com',
    successUrl: 'https://docsflow.app/ok',
    cancelUrl: 'https://docsflow.app/no',
  });
  const sent = create.mock.calls[0][0] as any;
  expect(sent.allowed_payment_method_types).toEqual(['card']);
  // Removed from the API version this project pins: Stripe would refuse the request.
  expect(sent).not.toHaveProperty('payment_method_types');
  expect(sent.metadata).toEqual({ tenantId: TENANT });
  expect(sent.subscription_data.metadata).toEqual({ tenantId: TENANT });
});
