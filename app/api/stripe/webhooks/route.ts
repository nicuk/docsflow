import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { stripe } from '@/lib/stripe-client';
import { createServerClient } from '@supabase/ssr';
import Stripe from 'stripe';

const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

export async function POST(request: NextRequest) {
  let received = 'unknown event';

  try {
    const body = await request.text();
    const headersList = await headers();
    const signature = headersList.get('stripe-signature');

    if (!signature) {
      return NextResponse.json(
        { error: 'Missing signature' },
        { status: 400 }
      );
    }

    let event: Stripe.Event;

    try {
      event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
    } catch (err) {
      return NextResponse.json(
        { error: 'Invalid signature' },
        { status: 400 }
      );
    }

    received = `${event.type} ${event.id}`;

    // Initialize Supabase client
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      {
        cookies: {
          get() { return undefined; },
          set() {},
          remove() {},
        },
      }
    );

    // Handle the event
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleCheckoutCompleted(session, supabase);
        break;
      }
      
      case 'invoice.payment_succeeded':
      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        // Moved under `parent` in Stripe's 2025-03-31 API; older webhook endpoints still send the first form.
        const subscription =
          (invoice as any).subscription ?? invoice.parent?.subscription_details?.subscription;
        if (subscription) await refreshSubscription(idOf(subscription), supabase);
        break;
      }
      
      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        await refreshSubscription(subscription.id, supabase);
        break;
      }
      
      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionCanceled(subscription, supabase);
        break;
      }
      
      default:
        break;
    }

    return NextResponse.json({ received: true });

  } catch (error) {
    // A 500 makes Stripe send the event again later, and lists it as failed in its dashboard.
    console.error(`Stripe webhook failed (${received}):`, error);
    return NextResponse.json(
      { error: 'Webhook handler failed' },
      { status: 500 }
    );
  }
}

// The handlers throw when a change cannot be saved, so POST answers 500 and Stripe retries.
// A retry can arrive days later, after newer events, so they save what Stripe says about the
// subscription now rather than what the event said then.

async function handleCheckoutCompleted(session: Stripe.Checkout.Session, supabase: any) {
  const tenantId = session.metadata?.tenantId;

  if (!tenantId || !session.subscription) {
    return;
  }

  const subscription = await stripe.subscriptions.retrieve(idOf(session.subscription));

  // Determine plan type from price ID
  const price = subscription.items.data[0].price;
  let planType = 'starter';

  // Map price ID to plan type (you'll need to set these in your .env)
  if (price.id === process.env.STRIPE_PROFESSIONAL_PRICE_ID) planType = 'professional';
  else if (price.id === process.env.STRIPE_ENTERPRISE_PRICE_ID) planType = 'enterprise';
  else if (price.id === process.env.STRIPE_UNLIMITED_PRICE_ID) planType = 'unlimited';

  // Stripe can send the same event twice, so match on its id instead of adding a second row.
  const { error: subscriptionError } = await supabase
    .from('subscriptions')
    .upsert({
      tenant_id: tenantId,
      stripe_subscription_id: subscription.id,
      stripe_customer_id: idOf(subscription.customer),
      plan_name: planType,
      price_cents: price.unit_amount || 0,
      currency: price.currency || 'usd',
      billing_cycle: price.recurring?.interval === 'year' ? 'yearly' : 'monthly',
      ...statusAndPeriod(subscription),
    }, { onConflict: 'stripe_subscription_id' });

  if (subscriptionError) throw subscriptionError;

  // A late retry can be for a subscription that has since ended and been replaced.
  if (subscription.status !== 'active' && subscription.status !== 'trialing') return;

  // Update tenant with subscription info
  const { error: tenantError } = await supabase
    .from('tenants')
    .update({
      plan_type: planType,
      subscription_status: 'active',
      updated_at: new Date().toISOString()
    })
    .eq('id', tenantId);

  if (tenantError) throw tenantError;
}

async function refreshSubscription(subscriptionId: string, supabase: any) {
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);

  const { error } = await supabase
    .from('subscriptions')
    .update(statusAndPeriod(subscription))
    .eq('stripe_subscription_id', subscription.id);

  if (error) throw error;
}

async function handleSubscriptionCanceled(subscription: Stripe.Subscription, supabase: any) {
  const { error } = await supabase
    .from('subscriptions')
    .update({
      status: 'canceled',
      updated_at: new Date().toISOString()
    })
    .eq('stripe_subscription_id', subscription.id);

  if (error) throw error;
}

/** The columns of `subscriptions` that follow Stripe. */
function statusAndPeriod(subscription: Stripe.Subscription) {
  // Moved onto each item in Stripe's 2025-03-31 API; older webhook endpoints still send the second form.
  const period = subscription.items.data[0]?.current_period_end
    ? subscription.items.data[0]
    : (subscription as any);

  return {
    status: savedStatus(subscription.status),
    current_period_start: new Date(period.current_period_start * 1000).toISOString(),
    current_period_end: new Date(period.current_period_end * 1000).toISOString(),
    updated_at: new Date().toISOString()
  };
}

/** The `subscriptions` table accepts only these four statuses; Stripe has more. */
function savedStatus(status: Stripe.Subscription.Status) {
  switch (status) {
    case 'active':
    case 'trialing':
    case 'canceled':
      return status;
    case 'incomplete_expired':
      return 'canceled';
    default:
      return 'past_due';
  }
}

/** Stripe sends a linked object as its id, or in full when asked to expand it. */
const idOf = (linked: string | { id: string }) => (typeof linked === 'string' ? linked : linked.id);
