# Changelog

## Unreleased

- Scope Stripe Checkout webhooks to Podcast subscriptions and the owning deployment. Require processed test evidence in the journal check.

## v0.2.27 - 2026-12-17

- Return a campaign channel on saved links, derived from the existing UTM medium. No tracking or schema changes are needed.
- Fixed plain-Node sponsor and Launch Lab CLIs by making the shared HTTP import
  explicit, with subprocess regression coverage for JSON and synthetic-evidence
  boundaries in the default CI suite.
- Replaced the deleted staging website ref with a reviewed immutable commit;
  retained dry-run publishing and tested exact-ref reads without a fallback.
- Added content-independent prelaunch readiness with explicit content deferrals
  and a private golden canary.
- Added guarded show creation and empty-draft deletion with permanent identity
  tombstones and shared default provisioning.
- Consolidated processor workflow setup and cross-repository user-flow coverage.
- Consolidated project status and next steps into `docs/CURRENT_STATE.md`;
  removed obsolete handoff/deployment diaries and retired dispatch references.
- Split staging operations into deployment, migration validation, feature
  acceptance, and Launch Lab guides with linked procedures and historical evidence.

## v0.2.26 - 2026-08-06

### Shared bounded GitHub transport

- Advanced the immutable Dust Wave Platform pin to `v0.23.0`
  (`a0006c3e0c3f8ab814387491753989956adbbe94`) and replaced the local GitHub
  transport copy with the characterized Worker Core client.
- Preserved Podcast-owned repository, branch, publication schema, commit,
  authorization, credential, side-effect, deployment, and rollback policy.
- Reconciled the README, package map, roadmap, and changelog with the active
  release and exact independently reversible Platform boundary.
- Made the FFmpeg rendition processor regression portable to workspace paths
  containing spaces by using Node's canonical file-URL conversion, and report
  spawn errors explicitly instead of an unhelpful `undefined` failure.

## v0.2.25 - 2026-08-06

### Shared HTTP and validation primitives

- Advanced the immutable Platform pin to `v0.20.0` and adopted bounded request
  validation, managed provider-fetch timeout, and policy-injected CORS/JSON
  response primitives after consumer characterization.
- Removed the superseded local transport copies while retaining Podcast-owned
  schemas, authorization, allowed origins, CSRF, cache, retry, storage,
  credentials, deployment, and rollback policy.

## v0.2.24 - 2026-08-06

### Shared Resend webhook verification

- Advanced the immutable Platform pin to `v0.16.0` and adopted the bounded
  raw-body Resend/Svix signature verifier.
- Retained Podcast-owned templates, recipients, consent, delivery journal,
  suppression, provider transport, retry policy, credentials, routes, webhook
  effects, deployment, and rollback.

Earlier release history remains available through immutable Git tags and the
repository commit history.
