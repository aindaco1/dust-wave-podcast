import { describe, it, expect } from "vitest";
import { hmacSha256, sha256Hex } from "@dustwave/worker-core/crypto";
import { sqliteD1, migratedSqlite } from "./sqlite-d1-fixture.mjs";
import {
  ADMIN_SESSION_COOKIE,
  requireAdmin,
  requireRecentAdminAuthentication,
} from "../src/admin-auth";
import { communitySignIn } from "../src/community-sign-in";
import type { PodcastEnv } from "../src/env";

describe("opt-in Community sign-in", () => {
  it("requires both proofs, keeps scope and age, and denies revoked or unlinked sessions", async () => {
    const sql = migratedSqlite();
    try {
      const site = "https://site.example.test",
        owner = "owner@example.test";
      const digest = (s: string) => sha256Hex("secret:" + s);
      const emailHash = await hmacSha256(owner, "pepper", "hex");
      sql
        .prepare(
          "INSERT INTO admin_users(id,email_lookup_hash,status,last_authenticated_at) VALUES('u',?,'active',datetime('now','-1 hour'))",
        )
        .run(emailHash);
      sql
        .prepare(
          "INSERT INTO admin_user_roles(id,admin_user_id,role) VALUES('r','u','analyst')",
        )
        .run();
      sql
        .prepare(
          "INSERT INTO admin_sessions(token_hash,admin_user_id,csrf_token_hash,expires_at) VALUES(?,'u',?,datetime('now','+8 hours'))",
        )
        .run(await digest("direct"), await digest("csrf"));
      let active = true,
        outage = false,
        age = 60000;
      const env = {
        DB: sqliteD1(sql),
        SITE_ORIGIN: site,
        ALLOWED_ORIGINS: site,
        ADMIN_SESSION_SECRET: "secret",
        ADMIN_EMAIL_LOOKUP_PEPPER: "pepper",
        DASHBOARD_PODCAST_EMAIL: owner,
        COMMUNITY_ACCESS: {
          async redeem(ticket: string, challenge: string) {
            return ticket === "fixture" &&
              challenge === (await sha256Hex("browser"))
              ? {
                  subject: "subject",
                  reference: "reference",
                  issuedAt: Date.now() - age,
                }
              : null;
          },
          async active() {
            if (outage) throw new Error("offline");
            return active;
          },
        },
      } as unknown as PodcastEnv;
      const cookie = ADMIN_SESSION_COOKIE + "=direct";
      const req = (auth: string, origin = site) =>
        new Request("https://feeds.example.test/v1/admin/community/login", {
          method: "POST",
          headers: {
            origin,
            cookie: auth + "; dw_dashboard=browser",
            "x-podcast-csrf": "csrf",
            "content-type": "application/json",
          },
        });
      const call = (op: string, auth = "", ticket = "fixture") =>
        communitySignIn(req(auth), env, op, { ticket });
      expect(
        (
          await communitySignIn(
            req(cookie, "https://other.example"),
            env,
            "link",
            { ticket: "fixture" },
          )
        ).status,
      ).toBe(403);
      expect((await call("login")).ok).toBe(false);
      expect((await call("link")).ok).toBe(false);
      expect((await call("link", cookie, "wrong")).ok).toBe(false);
      const noCsrf = req(cookie);
      noCsrf.headers.delete("x-podcast-csrf");
      expect(
        (await communitySignIn(noCsrf, env, "link", { ticket: "fixture" }))
          .status,
      ).toBe(403);
      env.DASHBOARD_PODCAST_EMAIL = "another@example.test";
      expect((await call("link", cookie)).status).toBe(403);
      env.DASHBOARD_PODCAST_EMAIL = owner;
      age = 901000;
      expect((await call("link", cookie)).status).toBe(403);
      age = 60000;
      expect((await call("link", cookie)).ok).toBe(true);
      age = 28801000;
      expect((await call("login")).status).toBe(403);
      age = 60000;
      expect((await call("login", cookie)).status).toBe(409);
      const response = await call("login");
      expect(response.ok).toBe(true);
      const derived = response.headers.get("set-cookie")!.split(";")[0];
      expect(
        (await requireAdmin(req(derived), env, { allowedRoles: ["analyst"] }))
          .ok,
      ).toBe(true);
      expect(
        (
          await requireAdmin(req(derived), env, {
            allowedRoles: ["super_admin"],
          })
        ).ok,
      ).toBe(false);
      expect(
        (await requireRecentAdminAuthentication(req(derived), env, "u"))
          ?.status,
      ).toBe(403);
      outage = true;
      expect((await requireAdmin(req(derived), env)).ok).toBe(false);
      expect((await requireAdmin(req(cookie), env)).ok).toBe(true);
      outage = false;
      active = false;
      expect((await requireAdmin(req(derived), env)).ok).toBe(false);
      active = true;
      expect((await call("unlink", cookie)).ok).toBe(true);
      expect((await requireAdmin(req(derived), env)).ok).toBe(false);
      expect((await call("login")).ok).toBe(false);
      expect((await requireAdmin(req(cookie), env)).ok).toBe(true);
      expect((await call("link", cookie)).ok).toBe(true);
      sql
        .prepare("UPDATE admin_users SET status='suspended' WHERE id='u'")
        .run();
      sql.prepare("UPDATE admin_users SET status='active' WHERE id='u'").run();
      expect((await call("login")).status).toBe(403);
      expect(
        sql
          .prepare(
            "SELECT count(*) AS n FROM admin_audit_events WHERE action='community_unlink'",
          )
          .get()?.n,
      ).toBe(2);
    } finally {
      sql.close();
    }
  });
});
