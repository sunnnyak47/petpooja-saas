# SuperAdmin console — canonical surface (Batch 5, 28 Dec 2026)

**Canonical:** the in-frontend platform console in `frontend/` — login at
`/superadmin-login`, landing Analytics, chains at `/super-admin`, tenant
detail at `/chain/:id`, plus Billing / Invoicing / Feature Access /
Announcements / Platform Health / Audit Trail / Impersonation Log /
Platform Staff pages. It shares the cloud POS design tokens
(`frontend/src/index.css` CSS variables), so GUI/theme stays unified.

**Removed:** the standalone `superadmin-frontend/` app (5 pages: dashboard,
chain list, revenue, system config, login). It was a weaker duplicate —
no suspend/activate, plan, billing, feature-flag, audit or impersonation
workflows — with its own dark theme. Do not resurrect it; add platform
features to the in-frontend console instead. The old Vercel project that
served it should be retired by the owner (not done from code).

## Workflows
- Tenant list: server search (name/email/phone/owner) + status filter
  (active/suspended/trial/paid/dunning/expired) + plan + region
  (`GET /api/superadmin/chains`).
- Tenant detail (`GET /api/superadmin/chains/:id`): outlets, users+roles,
  latest subscription, real subscription invoices/payments, usage metrics,
  feature flags, recent audit rows — with suspend/activate (reason
  required to suspend), plan change, feature toggles and impersonation
  actions on the same screen.
- Impersonation: reason required, 15-minute token, `allow_impersonation`
  platform setting enforced, banner with live countdown + auto-exit,
  audit-logged (AuditLog + impersonation log). The audit log is not
  client-writable (no POST endpoint).
- Plans: CRUD incl. soft-delete (refused while subscriptions use the plan)
  at `/api/billing/admin/plans`; limits on the plan row.
- Announcements: created in console, delivered to tenants via
  `GET /api/superadmin/announcements/for-chain/:id` (own-chain tenant or
  platform support permission only).
- Honest data: dashboard/live-stats errors surface as errors — no mock
  stats fallbacks.

All platform endpoints are role/permission guarded
(`requirePlatformPermission`); tenant users can only read their own
chain's announcements.
