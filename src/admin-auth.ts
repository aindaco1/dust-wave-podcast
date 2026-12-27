import {
  getCookie,
  hmacSha256,
  normalizeEmail,
  randomToken,
  sha256Hex,
  timingSafeEqual
} from "@dustwave/worker-core/crypto";
import { verifyTurnstile } from "@dustwave/worker-core/turnstile";

import type { PodcastEnv } from "./env";
import { privateJson } from "./http";
import {
  consumePasswordlessRateLimit,
  isValidEmailAddress,
  normalizeLoginLanguage,
  passwordlessClientHash,
  passwordlessSessionCookie,
  trustedSiteOrigin
} from "./passwordless-security";
import { sendAdminMagicLink } from "./resend";
import { isTruthy } from "./validation";

export const ADMIN_SESSION_COOKIE = "dustwave_podcast_admin_session";
const LOGIN_TTL_SECONDS = 15 * 60;
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const CSRF_HEADER = "x-podcast-csrf";
const AUTH_RATE_LIMITS = {
  startClient: { action: "start_client", windowSeconds: 15 * 60, maximum: 10 },
  startEmail: { action: "start_email", windowSeconds: 60 * 60, maximum: 5 },
  exchangeClient: {
    action: "exchange_client",
    windowSeconds: 15 * 60,
    maximum: 30
  }
} as const;

export type AdminRole = "super_admin" | "admin" | "producer" | "analyst";

export interface AdminIdentity {
  id: string;
  roles: Array<{ role: AdminRole; showId: string | null }>;
}

export interface AdminAuthorization {
  identity: AdminIdentity;
  sessionTokenHash: string;
  remainingSeconds?: number;
}

export type IssuedAdminLoginToken = {
  adminUserId: string;
  deliveryKey: string;
  loginUrl: string;
};

export const SHOW_ADMINS: AdminRole[] = ["super_admin", "admin"];

export function isGlobalAdmin(identity: AdminIdentity): boolean {
  return identity.roles.some(({ role, showId }) =>
    role === "super_admin" || (role === "admin" && showId === null)
  );
}

export function hasAdminRoleForShow(
  identity: AdminIdentity,
  allowedRoles?: AdminRole[],
  showId?: string | null
): boolean {
  return identity.roles.some(({ role, showId: roleShowId }) =>
    (!allowedRoles || allowedRoles.includes(role))
    && (
      role === "super_admin"
      || !showId
      || roleShowId === null
      || roleShowId === showId
    )
  );
}

function authConfigured(env: PodcastEnv): boolean {
  return Boolean(
    env.ADMIN_EMAIL_LOOKUP_PEPPER
    && env.ADMIN_SESSION_SECRET
    && env.RESEND_API_KEY
  );
}

function sessionCookie(
  env: PodcastEnv,
  token: string,
  maximumAge = SESSION_TTL_SECONDS
): string {
  return passwordlessSessionCookie({
    cookieName: ADMIN_SESSION_COOKIE,
    environment: env.ENVIRONMENT,
    maximumAge,
    path: "/v1/admin",
    token
  });
}

function clearSessionCookie(env: PodcastEnv): string {
  return sessionCookie(env, "", 0);
}

export async function emailLookupHash(env: PodcastEnv, email: string): Promise<string> {
  return hmacSha256(email, env.ADMIN_EMAIL_LOOKUP_PEPPER || "", "hex");
}

function adminLoginUrl(
  env: PodcastEnv,
  returnPath: string,
  token: string
): string | null {
  if (!env.SITE_ORIGIN || returnPath.length > 768) return null;
  try {
    const site = new URL(env.SITE_ORIGIN);
    const target = new URL(returnPath, site);
    if (
      target.origin !== site.origin
      || !["/admin/podcasts/", "/es/admin/podcasts/"].includes(
        target.pathname
      )
      || target.username
      || target.password
      || target.hash
    ) {
      return null;
    }
    target.hash = `magic-link=${encodeURIComponent(token)}`;
    return target.toString();
  } catch {
    return null;
  }
}

export async function issueAdminLoginToken(
  env: PodcastEnv,
  {
    allowedRoles,
    email: rawEmail,
    returnPath = "/admin/podcasts/",
    showId,
    stableSeed
  }: {
    allowedRoles?: AdminRole[];
    email: string;
    returnPath?: string;
    showId?: string | null;
    stableSeed?: string;
  }
): Promise<IssuedAdminLoginToken | null> {
  if (!env.ADMIN_EMAIL_LOOKUP_PEPPER || !env.ADMIN_SESSION_SECRET) {
    return null;
  }
  const email = normalizeEmail(rawEmail);
  if (!isValidEmailAddress(email)) return null;
  if (stableSeed && !/^[a-f0-9]{64}$/.test(stableSeed)) return null;
  if (!adminLoginUrl(env, returnPath, "validation")) return null;

  const admin = await env.DB
    .prepare(
      `SELECT id
       FROM admin_users
       WHERE email_lookup_hash = ? AND status IN ('invited', 'active')`
    )
    .bind(await emailLookupHash(env, email))
    .first<{ id: string }>();
  if (!admin) return null;
  if (
    allowedRoles
    && !hasAdminRoleForShow(
      await loadAdminIdentity(env.DB, admin.id),
      allowedRoles,
      showId
    )
  ) {
    return null;
  }

  const token = stableSeed
    ? await hmacSha256(
      `podcast-admin-action:${stableSeed}`,
      env.ADMIN_SESSION_SECRET,
      "hex"
    )
    : randomToken(32);
  const loginUrl = adminLoginUrl(env, returnPath, token);
  if (!loginUrl) return null;
  const tokenHash = await sha256Hex(`${env.ADMIN_SESSION_SECRET}:${token}`);
  await env.DB
    .prepare(
      `INSERT INTO admin_login_tokens (
         token_hash, admin_user_id, expires_at
       ) VALUES (?, ?, datetime('now', '+15 minutes'))
       ON CONFLICT(token_hash) DO UPDATE SET
         expires_at = excluded.expires_at
       WHERE admin_login_tokens.admin_user_id = excluded.admin_user_id
         AND admin_login_tokens.consumed_at IS NULL`
    )
    .bind(tokenHash, admin.id)
    .run();
  return {
    adminUserId: admin.id,
    deliveryKey: stableSeed ?? tokenHash,
    loginUrl
  };
}

function adminTurnstileSecretEnvNames(env: PodcastEnv): string[] {
  const stagingBypass = env.ENVIRONMENT === "staging"
    && String(env.ADMIN_TURNSTILE_REQUIRED ?? "").trim().toLowerCase()
      === "false";
  return stagingBypass ? [] : ["TURNSTILE_SECRET_KEY"];
}

export async function startAdminLogin(
  request: Request,
  env: PodcastEnv,
  body: Record<string, unknown>
): Promise<Response> {
  if (!authConfigured(env)) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: "admin_auth_not_configured" },
      { status: 503 }
    );
  }
  if (!trustedSiteOrigin(request, env.SITE_ORIGIN)) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: "origin_not_allowed" },
      { status: 403 }
    );
  }

  const challenge = await verifyTurnstile(
    request,
    env,
    String(body.turnstileToken ?? request.headers.get("x-turnstile-token") ?? ""),
    {
      action: "podcast_admin_login",
      secretEnvNames: adminTurnstileSecretEnvNames(env),
      requiredEnvName: "ADMIN_TURNSTILE_REQUIRED"
    }
  );
  if (!challenge.ok) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: challenge.code },
      { status: challenge.status }
    );
  }

  const email = normalizeEmail(body.email);
  const clientHash = await passwordlessClientHash(
    request,
    env.ADMIN_SESSION_SECRET,
    "podcast-admin-auth-client"
  );
  const clientAllowed = await consumePasswordlessRateLimit(
    env.DB,
    "admin_auth_rate_limit_buckets",
    AUTH_RATE_LIMITS.startClient,
    clientHash
  );
  if (!isValidEmailAddress(email)) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { accepted: true },
      { status: 202 }
    );
  }

  const lookupHash = await emailLookupHash(env, email);
  const emailAllowed = await consumePasswordlessRateLimit(
    env.DB,
    "admin_auth_rate_limit_buckets",
    AUTH_RATE_LIMITS.startEmail,
    lookupHash
  );
  if (!clientAllowed || !emailAllowed) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { accepted: true },
      { status: 202, headers: { "retry-after": "900" } }
    );
  }
  let exposedLoginUrl: string | undefined;
  const language = normalizeLoginLanguage(body.preferredLanguage);
  const issued = await issueAdminLoginToken(env, {
    email,
    returnPath: language === "es"
      ? "/es/admin/podcasts/"
      : "/admin/podcasts/"
  });
  if (issued) {
    const exposeLink = env.ENVIRONMENT === "staging"
      && isTruthy(env.ADMIN_AUTH_EXPOSE_LOGIN_LINK);
    if (exposeLink) {
      exposedLoginUrl = issued.loginUrl;
    } else {
      const delivery = await sendAdminMagicLink(env, {
        email,
        loginUrl: issued.loginUrl,
        language,
        deliveryKey: issued.deliveryKey
      });
      if (!delivery.sent) {
        console.error(JSON.stringify({
          level: "error",
          event: "admin_login_delivery_failed",
          adminUserId: issued.adminUserId,
          failureCode: delivery.failureCode ?? "provider_unavailable",
          providerStatus: delivery.providerStatus ?? null,
          diagnosticCode: delivery.diagnosticCode ?? null
        }));
      }
    }
  }

  return privateJson(
    request,
    env.ALLOWED_ORIGINS,
    { accepted: true, ...(exposedLoginUrl ? { loginUrl: exposedLoginUrl } : {}) },
    { status: 202 }
  );
}

// Separate buckets keep linked login attempts from exhausting direct recovery.
export async function allowAdminExchange(request: Request, env: PodcastEnv, secret: string, namespace: string) {
  return consumePasswordlessRateLimit(
    env.DB,
    "admin_auth_rate_limit_buckets",
    AUTH_RATE_LIMITS.exchangeClient,
    await passwordlessClientHash(request, secret, namespace)
  );
}

export async function exchangeAdminLogin(
  request: Request,
  env: PodcastEnv,
  body: Record<string, unknown>
): Promise<Response> {
  if (!env.ADMIN_SESSION_SECRET) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: "admin_auth_not_configured" },
      { status: 503 }
    );
  }
  if (!trustedSiteOrigin(request, env.SITE_ORIGIN)) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: "origin_not_allowed" },
      { status: 403 }
    );
  }
  const clientAllowed = await allowAdminExchange(
    request, env, env.ADMIN_SESSION_SECRET, "podcast-admin-auth-client"
  );
  if (!clientAllowed) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: "rate_limited" },
      { status: 429, headers: { "retry-after": "900" } }
    );
  }
  const token = String(body.token ?? "").trim();
  if (!token || token.length > 256) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: "invalid_or_expired_token" },
      { status: 401 }
    );
  }
  const tokenHash = await sha256Hex(`${env.ADMIN_SESSION_SECRET}:${token}`);
  const consumed = await env.DB
    .prepare(
      `UPDATE admin_login_tokens
       SET consumed_at = datetime('now')
       WHERE token_hash = ?
         AND consumed_at IS NULL
         AND expires_at > datetime('now')
       RETURNING admin_user_id`
    )
    .bind(tokenHash)
    .first<{ admin_user_id: string }>();
  if (!consumed) {
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: "invalid_or_expired_token" },
      { status: 401 }
    );
  }

  return issueAdminSession(request, env, consumed.admin_user_id);
}

async function pairingOptions(env: PodcastEnv, id: string, derived: boolean) {
  if (!env.COMMUNITY_ACCESS || !env.DASHBOARD_PODCAST_EMAIL || !env.ADMIN_EMAIL_LOOKUP_PEPPER || derived) return {};
  const eligible = await env.DB.prepare(`SELECT l.subject FROM admin_users u
    LEFT JOIN community_links l ON l.admin_user_id=u.id
    WHERE u.id=? AND u.email_lookup_hash=? AND u.status='active'`)
    .bind(id, await emailLookupHash(env, normalizeEmail(env.DASHBOARD_PODCAST_EMAIL)))
    .first<{subject: string | null}>();
  return eligible ? { pairing: eligible.subject ? "linked" : "available" } : {};
}

// Separate the derived session namespace so a rollback cannot treat one as a direct login.
function sessionHash(env: PodcastEnv, token: string) {
  return sha256Hex(`${token.startsWith("dw.") ? "community:" : ""}${env.ADMIN_SESSION_SECRET}:${token}`);
}

export async function issueAdminSession(
  request: Request, env: PodcastEnv, userId: string,
  source?: { subject: string; reference: string; issuedAt: number }
): Promise<Response> {
  const age = SESSION_TTL_SECONDS - (source ? Math.ceil((Date.now() - source.issuedAt) / 1000) : 0);
  if (age <= 0) return privateJson(request, env.ALLOWED_ORIGINS,
    { error: "recent_authentication_required" }, { status: 403 });
  const sessionToken = (source ? "dw." : "") + randomToken(32);
  const csrfToken = randomToken(24);
  const sessionTokenHash = await sessionHash(env, sessionToken);
  const csrfTokenHash = await sha256Hex(`${env.ADMIN_SESSION_SECRET}:${csrfToken}`);
  const issued = await env.DB.prepare(
    `INSERT INTO admin_sessions (
       token_hash, admin_user_id, csrf_token_hash, expires_at, community_subject, community_reference
     ) SELECT ?, ?, ?, datetime('now', ?), ?, ?
       WHERE ? IS NULL OR EXISTS (
         SELECT 1 FROM community_links l JOIN admin_users u ON u.id=l.admin_user_id
         WHERE l.subject=? AND u.id=? AND u.status='active'
       )`
  ).bind(
    sessionTokenHash, userId, csrfTokenHash, `+${age} seconds`, source?.subject ?? null,
    source?.reference ?? null, source?.subject ?? null, source?.subject ?? null, userId
  ).run();
  if (source && !issued.meta.changes) return privateJson(request, env.ALLOWED_ORIGINS,
    { error: "unauthorized" }, { status: 401 });
  if (!source) {
    await env.DB
      .prepare(
        `UPDATE admin_users
         SET
           status = 'active',
           activated_at = COALESCE(activated_at, datetime('now')),
           last_authenticated_at = datetime('now'),
           updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(userId)
      .run();
  }
  const identity = await loadAdminIdentity(env.DB, userId);
  return privateJson(
    request,
    env.ALLOWED_ORIGINS,
    {
      authenticated: true,
      identity,
      csrfToken,
      expiresInSeconds: age,
      ...await pairingOptions(env, userId, Boolean(source))
    },
    {
      headers: { "set-cookie": sessionCookie(env, sessionToken, age) }
    }
  );
}

async function loadAdminIdentity(
  db: D1Database,
  adminUserId: string
): Promise<AdminIdentity> {
  const roles = await db
    .prepare(
      `SELECT role, show_id
       FROM admin_user_roles
       WHERE admin_user_id = ?
       ORDER BY role, show_id`
    )
    .bind(adminUserId)
    .all<{ role: AdminRole; show_id: string | null }>();
  return {
    id: adminUserId,
    roles: roles.results.map(({ role, show_id }) => ({ role, showId: show_id }))
  };
}

export async function requireAdmin(
  request: Request,
  env: PodcastEnv,
  {
    allowedRoles,
    globalAdmin = false,
    requireCsrf = false,
    showId
  }: {
    allowedRoles?: AdminRole[];
    globalAdmin?: boolean;
    requireCsrf?: boolean;
    showId?: string | null;
  } = {}
): Promise<{ ok: true; authorization: AdminAuthorization } | { ok: false; response: Response }> {
  const sessionToken = getCookie(request, ADMIN_SESSION_COOKIE);
  if (!sessionToken || !env.ADMIN_SESSION_SECRET) {
    return {
      ok: false,
      response: privateJson(
        request,
        env.ALLOWED_ORIGINS,
        { error: "unauthorized" },
        { status: 401 }
      )
    };
  }
  const sessionTokenHash = await sessionHash(env, sessionToken);
  const session = await env.DB
    .prepare(
      `SELECT s.admin_user_id, s.csrf_token_hash, s.community_subject, s.community_reference,
              u.email_lookup_hash, unixepoch(s.expires_at) - unixepoch('now') AS remaining
       FROM admin_sessions s
       JOIN admin_users u ON u.id = s.admin_user_id
       WHERE s.token_hash = ?
         AND s.revoked_at IS NULL
         AND (s.community_subject IS NULL OR EXISTS (SELECT 1 FROM community_links l
           WHERE l.subject=s.community_subject AND l.admin_user_id=s.admin_user_id))
         AND s.expires_at > datetime('now')
         AND u.status = 'active'`
    )
    .bind(sessionTokenHash)
    .first<{ admin_user_id: string; csrf_token_hash: string; community_subject?: string; community_reference?: string; email_lookup_hash?: string; remaining?: number }>();
  let valid = true;
  if (session?.community_subject) {
    try {
      valid = Boolean(env.DASHBOARD_PODCAST_EMAIL && env.ADMIN_EMAIL_LOOKUP_PEPPER &&
        env.COMMUNITY_ACCESS && session.community_reference &&
        session.email_lookup_hash === await emailLookupHash(env, normalizeEmail(env.DASHBOARD_PODCAST_EMAIL)) &&
        await env.COMMUNITY_ACCESS.active(session.community_subject, session.community_reference));
    } catch {
      return { ok: false, response: privateJson(request, env.ALLOWED_ORIGINS,
        { error: "service_unavailable" }, { status: 503 }) };
    }
  }
  if (!session || !valid) {
    return {
      ok: false,
      response: privateJson(
        request,
        env.ALLOWED_ORIGINS,
        { error: "unauthorized" },
        { status: 401, headers: { "set-cookie": clearSessionCookie(env) } }
      )
    };
  }

  if (requireCsrf) {
    if (!trustedSiteOrigin(request, env.SITE_ORIGIN)) {
      return {
        ok: false,
        response: privateJson(
          request,
          env.ALLOWED_ORIGINS,
          { error: "origin_not_allowed" },
          { status: 403 }
        )
      };
    }
    const csrfToken = request.headers.get(CSRF_HEADER) ?? "";
    const csrfHash = await sha256Hex(`${env.ADMIN_SESSION_SECRET}:${csrfToken}`);
    if (!timingSafeEqual(csrfHash, session.csrf_token_hash)) {
      return {
        ok: false,
        response: privateJson(
          request,
          env.ALLOWED_ORIGINS,
          { error: "invalid_csrf_token" },
          { status: 403 }
        )
      };
    }
  }

  const identity = await loadAdminIdentity(env.DB, session.admin_user_id);
  if ((globalAdmin && !isGlobalAdmin(identity)) || !hasAdminRoleForShow(identity, allowedRoles, showId)) {
    return {
      ok: false,
      response: privateJson(
        request,
        env.ALLOWED_ORIGINS,
        { error: "forbidden" },
        { status: 403 }
      )
    };
  }

  await env.DB
    .prepare(
      `UPDATE admin_sessions
       SET last_seen_at = datetime('now')
       WHERE token_hash = ?
         AND last_seen_at < datetime('now', '-5 minutes')`
    )
    .bind(sessionTokenHash)
    .run();
  return {
    ok: true,
    authorization: { identity, sessionTokenHash, remainingSeconds: session.remaining }
  };
}

export async function requireRecentAdminAuthentication(
  request: Request,
  env: PodcastEnv,
  adminUserId: string
): Promise<Response | null> {
  const recent = await env.DB
    .prepare(
      `SELECT 1 AS recent
       FROM admin_users
       WHERE id = ?
         AND status = 'active'
         AND last_authenticated_at >= datetime('now', '-15 minutes')`
    )
    .bind(adminUserId)
    .first<{ recent: number }>();
  if (recent && !getCookie(request, ADMIN_SESSION_COOKIE)?.startsWith("dw.")) return null;
  return privateJson(
    request,
    env.ALLOWED_ORIGINS,
    { error: "recent_authentication_required" },
    { status: 403 }
  );
}

export function forbiddenAdminAccess(
  request: Request,
  env: PodcastEnv
): { ok: false; response: Response } {
  return {
    ok: false,
    response: privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { error: "forbidden" },
      { status: 403 }
    )
  };
}

export async function pruneAdminAuthState(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `DELETE FROM admin_auth_rate_limit_buckets
       WHERE expires_at <= datetime('now')`
    ),
    db.prepare(
      `DELETE FROM admin_login_tokens
       WHERE expires_at < datetime('now', '-1 day')
          OR consumed_at < datetime('now', '-1 day')`
    ),
    db.prepare(
      `DELETE FROM admin_sessions
       WHERE expires_at < datetime('now', '-1 day')
          OR revoked_at < datetime('now', '-1 day')`
    )
  ]);
}

export async function getAdminSession(
  request: Request,
  env: PodcastEnv
): Promise<Response> {
  const auth = await requireAdmin(request, env);
  if (!auth.ok) return auth.response;
  const csrfToken = randomToken(24);
  const csrfTokenHash = await sha256Hex(`${env.ADMIN_SESSION_SECRET}:${csrfToken}`);
  await env.DB
    .prepare(
      `UPDATE admin_sessions
       SET csrf_token_hash = ?, last_seen_at = datetime('now')
       WHERE token_hash = ?`
    )
    .bind(csrfTokenHash, auth.authorization.sessionTokenHash)
    .run();
  return privateJson(request, env.ALLOWED_ORIGINS, {
    authenticated: true,
    identity: auth.authorization.identity,
    ...await pairingOptions(env, auth.authorization.identity.id,
      Boolean(getCookie(request, ADMIN_SESSION_COOKIE)?.startsWith("dw."))),
    csrfToken,
    expiresInSeconds: auth.authorization.remainingSeconds ?? SESSION_TTL_SECONDS
  });
}

export async function logoutAdmin(
  request: Request,
  env: PodcastEnv
): Promise<Response> {
  const auth = await requireAdmin(request, env, { requireCsrf: true });
  if (!auth.ok) return auth.response;
  await env.DB
    .prepare(
      `UPDATE admin_sessions
       SET revoked_at = datetime('now')
       WHERE token_hash = ?`
    )
    .bind(auth.authorization.sessionTokenHash)
    .run();
  return privateJson(
    request,
    env.ALLOWED_ORIGINS,
    { authenticated: false },
    { headers: { "set-cookie": clearSessionCookie(env) } }
  );
}
