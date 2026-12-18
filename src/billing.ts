import {
  hmacSha256,
  normalizeEmail,
  randomToken,
  timingSafeEqual
} from "@dustwave/worker-core/crypto";
import { verifyStripeSignature } from "@dustwave/worker-core/stripe";

import { requireAdmin } from "./admin-auth";
import { projectStripeTaxEvent } from "./billing-tax-evidence";
import type { PodcastEnv } from "./env";
import {
  noStoreJson as webhookResponse,
  privateJson
} from "./http";
import { observeLaunchLabStripeReplay } from
  "./launch-lab-stripe-delivery";
import { SQL_UTC_NOW_RFC3339 } from "./sql-time";
import { subscriptionCheckoutConfigured } from "./tax-quotes";
import {
  isTruthy,
  recordOrNull,
  readBoundedText,
  RequestValidationError
} from "./validation";

type StripeEvent = {
  id?: string;
  type?: string;
  livemode?: boolean;
  created?: number;
  data?: { object?: Record<string, unknown> };
};

const STRIPE_SUBSCRIPTION_EVENT_TYPES = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed"
]);

export async function handleStripeWebhook(
  request: Request,
  env: PodcastEnv
): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    return webhookResponse({ error: "webhook_not_configured" }, 503);
  }
  let payload: string;
  try {
    payload = await readBoundedText(request, 1_000_000, "Webhook payload");
  } catch (error) {
    if (
      error instanceof RequestValidationError
      && error.code === "body_too_large"
    ) {
      return webhookResponse({ error: "payload_too_large" }, 413);
    }
    throw error;
  }
  const verification = await verifyStripeSignature(
    payload,
    request.headers.get("stripe-signature") ?? "",
    env.STRIPE_WEBHOOK_SECRET
  );
  if (!verification.valid) {
    return webhookResponse({ error: "invalid_signature" }, 400);
  }
  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    return webhookResponse({ error: "invalid_event" }, 400);
  }
  const eventCreated = event.created;
  if (
    !event.id
    || !event.type
    || typeof event.livemode !== "boolean"
    || typeof eventCreated !== "number"
    || !Number.isSafeInteger(eventCreated)
    || !event.data?.object
  ) {
    return webhookResponse({ error: "invalid_event" }, 400);
  }
  const expectedLive = String(env.STRIPE_MODE) === "live";
  if (event.livemode !== expectedLive) {
    return webhookResponse({ error: "mode_mismatch" }, 400);
  }

  const object = event.data.object;
  const inserted = await env.DB
    .prepare(
      `INSERT OR IGNORE INTO stripe_event_journal (
         event_id, event_type, livemode, provider_created_at,
         object_id, customer_id, subscription_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      event.id,
      event.type,
      event.livemode ? 1 : 0,
      eventCreated,
      stringOrNull(object.id),
      stringOrNull(object.customer),
      stripeEventSubscriptionId(event.type, object)
    )
    .run();
  if ((inserted.meta?.changes ?? 0) === 0) {
    const journal = await env.DB
      .prepare(
        `SELECT status
         FROM stripe_event_journal
         WHERE event_id = ?`
      )
      .bind(event.id)
      .first<{ status: string }>();
    if (journal?.status === "processed") {
      try {
        await observeLaunchLabStripeReplay(env, event);
      } catch {
        console.warn(JSON.stringify({
          level: "warn",
          event: "launch_lab_stripe_replay_observation_failed"
        }));
        return webhookResponse({
          error: "launch_lab_replay_observation_failed"
        }, 500);
      }
      return webhookResponse({ received: true, duplicate: true });
    }
    if (journal?.status === "ignored") {
      return webhookResponse({ received: true, duplicate: true });
    }
  }

  try {
    const processed = await projectStripeEvent(
      env,
      event.id,
      event.type,
      eventCreated,
      object
    );
    await env.DB
      .prepare(
        `UPDATE stripe_event_journal
         SET
           status = ?,
           last_error = NULL,
           processed_at = datetime('now')
         WHERE event_id = ?`
      )
      .bind(processed ? "processed" : "ignored", event.id)
      .run();
    return webhookResponse({ received: true });
  } catch (error) {
    const message = safeProjectionError(error);
    await env.DB
      .prepare(
        `UPDATE stripe_event_journal
         SET status = 'failed', last_error = ?
         WHERE event_id = ? AND status IN ('received', 'failed')`
      )
      .bind(message.slice(0, 500), event.id)
      .run();
    return webhookResponse({ error: "event_projection_failed" }, 500);
  }
}

export async function getBillingReadiness(
  request: Request,
  env: PodcastEnv
): Promise<Response> {
  const auth = await requireAdmin(request, env, {
    allowedRoles: ["super_admin"]
  });
  if (!auth.ok) return auth.response;
  const expectedMode = String(env.STRIPE_MODE) === "live" ? "live" : "test";
  const [
    shows,
    prices,
    approvedTaxes,
    failedEvents,
    invoiceTaxEvidence,
    taxChangePreviews
  ] = await Promise.all([
    env.DB.prepare(
      `SELECT id, title, billing_mode, stripe_product_id
       FROM shows
       WHERE test_fixture = 0
       ORDER BY title`
    ).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT
         price.id, price.show_id, price.billing_period, price.amount_cents,
         price.currency, price.stripe_price_id, price.stripe_lookup_key,
         price.provider_mode, price.active
       FROM show_prices price
       JOIN shows show_record ON show_record.id = price.show_id
       WHERE show_record.test_fixture = 0
       ORDER BY price.show_id, price.amount_cents`
    ).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS count
       FROM show_tax_rate_assignments a
       JOIN tax_rate_versions t ON t.id = a.tax_rate_version_id
       JOIN shows s ON s.id = a.show_id
       WHERE
         t.status = 'approved'
         AND t.rate_parts_per_million IS NOT NULL
         AND t.provider_mode = ?
         AND t.stripe_tax_rate_id IS NOT NULL
         AND t.effective_at <= ${SQL_UTC_NOW_RFC3339}
         AND (
           t.expires_at IS NULL
           OR t.expires_at > ${SQL_UTC_NOW_RFC3339}
         )
         AND s.billing_mode = ?
         AND s.test_fixture = 0`
    ).bind(expectedMode, expectedMode).first<{ count: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS count
       FROM stripe_event_journal
       WHERE status = 'failed'`
    ).first<{ count: number }>(),
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN reconciliation_status = 'matched' THEN 1 ELSE 0 END)
           AS matched,
         SUM(CASE WHEN reconciliation_status != 'matched' THEN 1 ELSE 0 END)
           AS attention
       FROM subscription_invoice_tax_evidence`
    ).first<{ total: number; matched: number | null; attention: number | null }>(),
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN preview_status = 'unchanged' THEN 1 ELSE 0 END)
           AS unchanged,
         SUM(CASE WHEN preview_status != 'unchanged' THEN 1 ELSE 0 END)
           AS attention
       FROM subscription_tax_change_previews`
    ).first<{
      total: number;
      unchanged: number | null;
      attention: number | null;
    }>()
  ]);
  return privateJson(request, env.ALLOWED_ORIGINS, {
    provider: "stripe",
    mode: expectedMode,
    configured: {
      apiKey: Boolean(env.STRIPE_SECRET_KEY),
      webhookSecret: Boolean(env.STRIPE_WEBHOOK_SECRET),
      listenerEmailHashing: Boolean(env.LISTENER_EMAIL_LOOKUP_PEPPER),
      checkoutRateLimitHashing: Boolean(env.TAX_QUOTE_HASH_SECRET),
      turnstile: Boolean(env.TURNSTILE_SECRET_KEY),
      portalConfiguration: Boolean(env.STRIPE_PORTAL_CONFIGURATION_ID)
    },
    checkoutEnabled: subscriptionCheckoutConfigured(env),
    checkoutKillSwitch: isTruthy(env.SUBSCRIPTION_CHECKOUT_ENABLED),
    taxCollectionEnabled: (approvedTaxes?.count ?? 0) > 0,
    taxCalculationVersion: "@dustwave/tax-core@0.1.0",
    failedWebhookEvents: failedEvents?.count ?? 0,
    invoiceTaxEvidence: {
      total: invoiceTaxEvidence?.total ?? 0,
      matched: invoiceTaxEvidence?.matched ?? 0,
      attention: invoiceTaxEvidence?.attention ?? 0
    },
    taxChangePreviews: {
      total: taxChangePreviews?.total ?? 0,
      unchanged: taxChangePreviews?.unchanged ?? 0,
      attention: taxChangePreviews?.attention ?? 0
    },
    shows: shows.results,
    prices: prices.results
  });
}

async function projectStripeEvent(
  env: PodcastEnv,
  eventId: string,
  type: string,
  eventCreated: number,
  object: Record<string, unknown>
): Promise<boolean> {
  const db = env.DB;
  if (type === "checkout.session.completed" || type === "checkout.session.expired") {
    const sessionId = stringOrNull(object.id);
    if (!sessionId) return false;
    // Both environments can receive the same account's signed test events.
    const owner = metadataString(object, "dustwave_podcast_environment");
    if (owner && owner !== env.ENVIRONMENT) {
      if (env.ENVIRONMENT && ["staging", "production"].includes(owner)) return false;
      throw new Error("checkout_environment_invalid");
    }
    if (type === "checkout.session.expired") {
      const expired = await db.prepare(
        `UPDATE subscription_checkout_attempts
         SET status = 'expired', updated_at = datetime('now')
         WHERE stripe_session_id = ? AND status = 'created'`
      ).bind(sessionId).run();
      return (expired.meta?.changes ?? 0) > 0;
    }
    const attemptId = checkoutAttemptId(object);
    const attempt = await findCheckoutAttempt(db, attemptId, sessionId);
    if (object.mode === "payment" || object.mode === "setup") {
      // Podcast only creates subscriptions. Never grant access from a different
      // checkout mode, even if its client reference happens to match.
      if (
        attempt || owner || metadataString(object, "dustwave_checkout_attempt_id")
        || attemptId?.startsWith("checkout_") || object.subscription
      ) {
        throw new Error("checkout_mode_mismatch");
      }
      return false;
    }
    if (!attempt) throw new Error("checkout_attempt_not_found");
    if (
      (attemptId && attempt.id !== attemptId)
      || (attempt.stripe_session_id && attempt.stripe_session_id !== sessionId)
    ) {
      throw new Error("checkout_session_mismatch");
    }
    verifyProviderCustomer(attempt.provider_customer_id, object.customer);
    await verifyCheckoutEmail(env, attempt.email_lookup_hash, object);
    const listenerId = await ensureListenerAccount(
      db,
      attempt.email_lookup_hash
    );
    const providerSubscriptionId = stringOrNull(object.subscription);
    if (providerSubscriptionId) {
      await upsertStripeSource(db, {
        listenerId,
        attempt,
        providerCustomerId: requiredString(object.customer, "customer"),
        providerSubscriptionId,
        status: ["paid", "no_payment_required"].includes(
          String(object.payment_status ?? "")
        ) ? "active" : "pending",
        currentPeriodEnd: null,
        providerEventId: eventId,
        providerEventCreatedAt: eventCreated
      });
    }
    await db
      .prepare(
        `UPDATE subscription_checkout_attempts
         SET
           listener_id = ?,
           status = 'completed',
           failure_code = NULL,
           updated_at = datetime('now')
         WHERE id = ? AND stripe_session_id = ?`
      )
      .bind(listenerId, attempt.id, sessionId)
      .run();
    return true;
  }
  if (STRIPE_SUBSCRIPTION_EVENT_TYPES.has(type)) {
    const subscriptionId = stringOrNull(object.id);
    if (!subscriptionId) return false;
    const status = type === "customer.subscription.deleted"
      ? "canceled"
      : normalizeSubscriptionStatus(String(object.status ?? ""));
    const currentPeriodEnd = subscriptionPeriodEnd(object);
    const metadataAttemptId = metadataString(
      object,
      "dustwave_checkout_attempt_id"
    );
    const attempt = metadataAttemptId
      ? await findCheckoutAttempt(db, metadataAttemptId, null)
      : null;
    if (attempt) {
      verifyProviderCustomer(attempt.provider_customer_id, object.customer);
      const listenerId = await ensureListenerAccount(
        db,
        attempt.email_lookup_hash
      );
      await upsertStripeSource(db, {
        listenerId,
        attempt,
        providerCustomerId: requiredString(object.customer, "customer"),
        providerSubscriptionId: subscriptionId,
        status,
        currentPeriodEnd,
        providerEventId: eventId,
        providerEventCreatedAt: eventCreated
      });
      await db
        .prepare(
          `UPDATE subscription_checkout_attempts
           SET listener_id = ?, updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(listenerId, attempt.id)
        .run();
      return true;
    }
    const source = await db
      .prepare(
        `SELECT listener_id, show_id
         FROM subscription_entitlement_sources
         WHERE
           provider = 'stripe'
           AND provider_subscription_id = ?`
      )
      .bind(subscriptionId)
      .first<{ listener_id: string; show_id: string }>();
    if (!source) return false;
    await db
      .prepare(
        `UPDATE subscription_entitlement_sources
         SET
           status = ?,
           current_period_end = ?,
           provider_event_id = ?,
           provider_event_created_at = ?,
           canceled_at = CASE
             WHEN ? = 'canceled' THEN datetime('now')
             ELSE canceled_at
           END,
           updated_at = datetime('now')
         WHERE
           provider = 'stripe'
           AND provider_subscription_id = ?
           AND (
             provider_event_created_at IS NULL
             OR provider_event_created_at < ?
           )`
      )
      .bind(
        status,
        currentPeriodEnd,
        eventId,
        eventCreated,
        status,
        subscriptionId,
        eventCreated
      )
      .run();
    await recomputeSubscriptionProjection(
      db,
      source.listener_id,
      source.show_id
    );
    return true;
  }
  return projectStripeTaxEvent(env, eventId, type, object);
}

type CheckoutProjectionRow = {
  id: string;
  stripe_session_id: string | null;
  show_id: string;
  price_id: string;
  email_lookup_hash: string;
  provider_customer_id: string | null;
};

type EntitlementStatus =
  | "pending"
  | "active"
  | "past_due"
  | "paused"
  | "canceled"
  | "expired";

async function findCheckoutAttempt(
  db: D1Database,
  attemptId: string | null,
  sessionId: string | null
): Promise<CheckoutProjectionRow | null> {
  if (!attemptId && !sessionId) return null;
  return db
    .prepare(
      `SELECT
         id, show_id, price_id, email_lookup_hash, provider_customer_id, stripe_session_id
       FROM subscription_checkout_attempts
       WHERE
         (? IS NOT NULL AND id = ?)
         OR (? IS NOT NULL AND stripe_session_id = ?)
       LIMIT 1`
    )
    .bind(attemptId, attemptId, sessionId, sessionId)
    .first<CheckoutProjectionRow>();
}

async function verifyCheckoutEmail(
  env: PodcastEnv,
  expectedHash: string,
  object: Record<string, unknown>
): Promise<void> {
  if (!env.LISTENER_EMAIL_LOOKUP_PEPPER) {
    throw new Error("listener_email_hashing_not_configured");
  }
  const details = recordOrNull(object.customer_details);
  const email = normalizeEmail(
    details?.email ?? object.customer_email
  );
  if (!email) return;
  const actualHash = await hmacSha256(
    email,
    env.LISTENER_EMAIL_LOOKUP_PEPPER,
    "hex"
  );
  if (!timingSafeEqual(actualHash, expectedHash)) {
    throw new Error("checkout_email_mismatch");
  }
}

async function ensureListenerAccount(
  db: D1Database,
  emailLookupHash: string
): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(emailLookupHash)) {
    throw new Error("invalid_listener_email_hash");
  }
  const listenerId = `listener_${randomToken(16)}`;
  await db
    .prepare(
      `INSERT OR IGNORE INTO listener_accounts (
         id, email_lookup_hash, email_ciphertext
       ) VALUES (?, ?, 'not_retained:stripe:v1')`
    )
    .bind(listenerId, emailLookupHash)
    .run();
  const listener = await db
    .prepare(
      `SELECT id
       FROM listener_accounts
       WHERE email_lookup_hash = ?`
    )
    .bind(emailLookupHash)
    .first<{ id: string }>();
  if (!listener) throw new Error("listener_projection_failed");
  return listener.id;
}

async function upsertStripeSource(
  db: D1Database,
  input: {
    listenerId: string;
    attempt: CheckoutProjectionRow;
    providerCustomerId: string;
    providerSubscriptionId: string;
    status: EntitlementStatus;
    currentPeriodEnd: string | null;
    providerEventId: string;
    providerEventCreatedAt: number;
  }
): Promise<void> {
  if (!/^cus_[A-Za-z0-9_]{6,128}$/.test(input.providerCustomerId)) {
    throw new Error("invalid_provider_customer");
  }
  if (!/^sub_[A-Za-z0-9_]{6,128}$/.test(input.providerSubscriptionId)) {
    throw new Error("invalid_provider_subscription");
  }
  await db
    .prepare(
      `INSERT INTO subscription_entitlement_sources (
         id, listener_id, show_id, price_id, provider,
         provider_customer_id, provider_subscription_id, status,
         current_period_end, provider_event_id, provider_event_created_at,
         canceled_at
       ) VALUES (
         ?, ?, ?, ?, 'stripe', ?, ?, ?, ?,
         ?, ?,
         CASE WHEN ? = 'canceled' THEN datetime('now') ELSE NULL END
       )
       ON CONFLICT (listener_id, show_id, provider)
       DO UPDATE SET
         price_id = excluded.price_id,
         provider_customer_id = excluded.provider_customer_id,
         provider_subscription_id = excluded.provider_subscription_id,
         status = excluded.status,
         current_period_end = excluded.current_period_end,
         provider_event_id = excluded.provider_event_id,
         provider_event_created_at = excluded.provider_event_created_at,
         canceled_at = CASE
           WHEN excluded.status = 'canceled' THEN datetime('now')
           ELSE NULL
         END,
         updated_at = datetime('now')
       WHERE
         subscription_entitlement_sources.provider_event_created_at IS NULL
         OR subscription_entitlement_sources.provider_event_created_at
           < excluded.provider_event_created_at`
    )
    .bind(
      `source_${randomToken(16)}`,
      input.listenerId,
      input.attempt.show_id,
      input.attempt.price_id,
      input.providerCustomerId,
      input.providerSubscriptionId,
      input.status,
      input.currentPeriodEnd,
      input.providerEventId,
      input.providerEventCreatedAt,
      input.status
    )
    .run();
  await recomputeSubscriptionProjection(
    db,
    input.listenerId,
    input.attempt.show_id
  );
}

export async function recomputeSubscriptionProjection(
  db: D1Database,
  listenerId: string,
  showId: string
): Promise<void> {
  const sources = await db
    .prepare(
      `SELECT
         price_id, provider, provider_customer_id,
         provider_subscription_id, status, current_period_end
       FROM subscription_entitlement_sources
       WHERE listener_id = ? AND show_id = ?`
    )
    .bind(listenerId, showId)
    .all<{
      price_id: string | null;
      provider: "stripe" | "pool" | "manual";
      provider_customer_id: string | null;
      provider_subscription_id: string | null;
      status: EntitlementStatus;
      current_period_end: string | null;
    }>();
  if (sources.results.length === 0) return;
  const now = Date.now();
  const ordered = [...sources.results].sort((left, right) => {
    const leftRank = sourceRank(left, now);
    const rightRank = sourceRank(right, now);
    return leftRank - rightRank;
  });
  const selected = ordered[0];
  const active = selected.status === "active"
    && (
      selected.current_period_end === null
      || Date.parse(selected.current_period_end) > now
    );
  const aggregateStatus: EntitlementStatus = active
    ? "active"
    : selected.status === "active"
      ? "expired"
      : selected.status;
  await db
    .prepare(
      `INSERT INTO subscriptions (
         id, listener_id, show_id, price_id, provider,
         provider_customer_id, provider_subscription_id, status,
         current_period_end, canceled_at
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?, ?, ?,
         CASE WHEN ? = 'canceled' THEN datetime('now') ELSE NULL END
       )
       ON CONFLICT (listener_id, show_id)
       DO UPDATE SET
         price_id = excluded.price_id,
         provider = excluded.provider,
         provider_customer_id = excluded.provider_customer_id,
         provider_subscription_id = excluded.provider_subscription_id,
         status = excluded.status,
         current_period_end = excluded.current_period_end,
         canceled_at = CASE
           WHEN excluded.status = 'canceled' THEN datetime('now')
           ELSE NULL
         END,
         updated_at = datetime('now')`
    )
    .bind(
      `subscription_${randomToken(16)}`,
      listenerId,
      showId,
      selected.price_id,
      selected.provider,
      selected.provider_customer_id,
      selected.provider_subscription_id,
      aggregateStatus,
      selected.current_period_end,
      aggregateStatus
    )
    .run();
}

export async function reconcileExpiredSubscriptionProjections(
  db: D1Database,
  maximum = 500
): Promise<number> {
  const targets = await db
    .prepare(
      `SELECT listener_id, show_id
       FROM subscription_entitlement_sources
       WHERE
         status = 'active'
         AND current_period_end IS NOT NULL
         AND current_period_end <= ${SQL_UTC_NOW_RFC3339}
       UNION
       SELECT listener_id, show_id
       FROM subscriptions
       WHERE
         status = 'active'
         AND current_period_end IS NOT NULL
         AND current_period_end <= ${SQL_UTC_NOW_RFC3339}
       LIMIT ?`
    )
    .bind(maximum)
    .all<{ listener_id: string; show_id: string }>();
  for (const target of targets.results) {
    await db
      .prepare(
        `UPDATE subscription_entitlement_sources
         SET status = 'expired', updated_at = datetime('now')
         WHERE
           listener_id = ?
           AND show_id = ?
           AND status = 'active'
           AND current_period_end IS NOT NULL
           AND current_period_end <= ${SQL_UTC_NOW_RFC3339}`
      )
      .bind(target.listener_id, target.show_id)
      .run();
    await recomputeSubscriptionProjection(
      db,
      target.listener_id,
      target.show_id
    );
  }
  return targets.results.length;
}

function sourceRank(
  source: {
    provider: "stripe" | "pool" | "manual";
    status: EntitlementStatus;
    current_period_end: string | null;
  },
  now: number
): number {
  const entitled = source.status === "active"
    && (
      source.current_period_end === null
      || Date.parse(source.current_period_end) > now
    );
  const statusRank: Record<EntitlementStatus, number> = {
    active: entitled ? 0 : 5,
    past_due: 2,
    paused: 3,
    pending: 4,
    canceled: 6,
    expired: 7
  };
  const providerRank = { stripe: 0, pool: 1, manual: 2 }[source.provider];
  return statusRank[source.status] * 10 + providerRank;
}

function checkoutAttemptId(object: Record<string, unknown>): string | null {
  return metadataString(object, "dustwave_checkout_attempt_id")
    || stringOrNull(object.client_reference_id);
}

function stripeEventSubscriptionId(
  type: string,
  object: Record<string, unknown>
): string | null {
  return STRIPE_SUBSCRIPTION_EVENT_TYPES.has(type)
    ? stringOrNull(object.id)
    : stringOrNull(object.subscription);
}

function metadataString(
  object: Record<string, unknown>,
  key: string
): string | null {
  return stringOrNull(recordOrNull(object.metadata)?.[key]);
}

function verifyProviderCustomer(
  expected: string | null,
  actualValue: unknown
): void {
  const actual = stringOrNull(actualValue);
  if (!expected || !actual || !timingSafeEqual(expected, actual)) {
    throw new Error("provider_customer_mismatch");
  }
}

function requiredString(value: unknown, name: string): string {
  const result = stringOrNull(value);
  if (!result) throw new Error(`missing_${name}`);
  return result;
}

function subscriptionPeriodEnd(
  object: Record<string, unknown>
): string | null {
  const legacy = unixDateTime(object.current_period_end);
  if (legacy) return legacy;
  const items = recordOrNull(object.items);
  const data = Array.isArray(items?.data) ? items.data : [];
  const periods = data
    .map((item) =>
      unixDateTime(recordOrNull(item)?.current_period_end)
    )
    .filter((value): value is string => Boolean(value))
    .sort();
  return periods[0] ?? null;
}

function unixDateTime(value: unknown): string | null {
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString();
}

function normalizeSubscriptionStatus(value: string): EntitlementStatus {
  if (["active", "trialing"].includes(value)) return "active";
  if (["past_due", "unpaid", "incomplete"].includes(value)) return "past_due";
  if (value === "paused") return "paused";
  if (["canceled", "incomplete_expired"].includes(value)) return "canceled";
  return "pending";
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function safeProjectionError(error: unknown): string {
  const message = error instanceof Error
    ? error.message
    : "event_projection_failed";
  return /^[a-z0-9_]{1,120}$/i.test(message)
    ? message
    : "event_projection_failed";
}
