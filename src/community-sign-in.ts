import {
  getCookie,
  normalizeEmail,
  randomToken,
  sha256Hex,
} from "@dustwave/worker-core/crypto";
import {
  ADMIN_SESSION_COOKIE,
  allowAdminExchange,
  emailLookupHash,
  issueAdminSession,
  requireAdmin,
} from "./admin-auth";
import { passwordlessSessionCookie } from "./passwordless-security";
import { privateJson } from "./http";
import type { PodcastEnv } from "./env";

const CHALLENGE_COOKIE = "dw_dashboard";

export async function communitySignIn(
  request: Request,
  env: PodcastEnv,
  operation: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const deny = (error = "unavailable", status = 403) =>
    privateJson(request, env.ALLOWED_ORIGINS, { error }, { status });
  const access = env.COMMUNITY_ACCESS;
  const owner = env.DASHBOARD_PODCAST_EMAIL;
  if (
    !access ||
    !owner ||
    !env.ADMIN_EMAIL_LOOKUP_PEPPER ||
    !env.ADMIN_SESSION_SECRET
  ) {
    return deny("not_found", 404);
  }
  if (
    request.headers.get("origin") !== env.SITE_ORIGIN ||
    request.headers.get("content-type")?.split(";")[0].trim() !==
      "application/json"
  ) {
    return deny("origin_not_allowed");
  }

  if (operation === "challenge") {
    const token = randomToken(32);
    return privateJson(
      request,
      env.ALLOWED_ORIGINS,
      { challenge: await sha256Hex(token) },
      {
        headers: {
          "set-cookie": passwordlessSessionCookie({
            cookieName: CHALLENGE_COOKIE,
            token,
            path: "/v1/admin/community",
            maximumAge: 60,
            environment: env.ENVIRONMENT,
          }),
        },
      },
    );
  }

  let userId = "",
    directHash = "";
  if (operation === "link" || operation === "unlink") {
    const auth = await requireAdmin(request, env, { requireCsrf: true });
    if (!auth.ok) return auth.response;
    userId = auth.authorization.identity.id;
    directHash = auth.authorization.sessionTokenHash;
    // Only a recent direct Podcast login may pair accounts. Derived sessions
    // never establish a new link or update the user's last authentication.
    const direct = await env.DB.prepare(
      `SELECT 1 FROM admin_sessions s
      JOIN admin_users u ON u.id=s.admin_user_id
      WHERE s.token_hash=? AND s.community_subject IS NULL
        AND s.created_at>datetime('now','-15 minutes') AND u.email_lookup_hash=?`,
    )
      .bind(
        auth.authorization.sessionTokenHash,
        await emailLookupHash(env, normalizeEmail(owner)),
      )
      .first();
    if (!direct) return deny("recent_authentication_required");
    if (operation === "unlink") {
      await env.DB.prepare("DELETE FROM community_links WHERE admin_user_id=?")
        .bind(userId)
        .run();
      return privateJson(request, env.ALLOWED_ORIGINS, { linked: false });
    }
  } else if (operation !== "login") {
    return deny("not_found", 404);
  } else if (getCookie(request, ADMIN_SESSION_COOKIE)) {
    return deny("existing_session", 409);
  }

  const nonce = getCookie(request, CHALLENGE_COOKIE);
  if (!nonce || typeof body.ticket !== "string" || body.ticket.length > 128)
    return deny();
  if (
    !(await allowAdminExchange(
      request,
      env,
      env.ADMIN_SESSION_SECRET,
      "community-exchange",
    ))
  ) {
    return deny("rate_limited", 429);
  }
  let proof;
  try {
    proof = await access.redeem(body.ticket, await sha256Hex(nonce), operation);
  } catch {
    return deny("service_unavailable", 503);
  }
  if (
    !proof ||
    !proof.subject ||
    !proof.reference ||
    !Number.isSafeInteger(proof.issuedAt) ||
    proof.issuedAt > Date.now()
  )
    return deny();

  if (operation === "link") {
    if (Date.now() - proof.issuedAt >= 900000)
      return deny("recent_authentication_required");
    const created = await env.DB.prepare(
      `INSERT OR IGNORE INTO community_links(subject,admin_user_id)
      SELECT ?,id FROM admin_users WHERE id=? AND status='active' AND EXISTS (
        SELECT 1 FROM admin_sessions WHERE token_hash=? AND admin_user_id=admin_users.id
        AND revoked_at IS NULL AND expires_at>datetime('now')
        AND community_subject IS NULL AND created_at>datetime('now','-15 minutes'))
        AND email_lookup_hash=?`,
    )
      .bind(
        proof.subject,
        userId,
        directHash,
        await emailLookupHash(env, normalizeEmail(owner)),
      )
      .run();
    if (!created.meta.changes) return deny("already_linked", 409);
    return privateJson(request, env.ALLOWED_ORIGINS, { linked: true });
  }

  const linked = await env.DB.prepare(
    `SELECT u.id FROM community_links l
    JOIN admin_users u ON u.id=l.admin_user_id WHERE l.subject=? AND u.status='active'
    AND u.email_lookup_hash=? AND EXISTS (SELECT 1 FROM admin_user_roles WHERE admin_user_id=u.id)`,
  )
    .bind(proof.subject, await emailLookupHash(env, normalizeEmail(owner)))
    .first<{ id: string }>();
  if (!linked) return deny();
  return issueAdminSession(request, env, linked.id, proof);
}
