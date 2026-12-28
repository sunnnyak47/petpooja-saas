# ⚠️ DEPRECATED — standalone SuperAdmin frontend

**Canonical SuperAdmin = the in-frontend platform pages** in `frontend/`
(routes `/super-admin`, `/platform-*`, `/revenue-analytics`, `/billing`,
`/announcements`, etc.). They have the full tenant lifecycle
(suspend/reactivate, plan changes, billing, transfer, delete, audit log,
impersonation) that this standalone app lacks.

This `superadmin-frontend/` app is kept only because it is still deployed
(domain-locked admin deployment) — do not add features here, do not hand it
out as "the admin panel", and plan to retire it once the deployment is
pointed at the main frontend. Known gaps: no suspend/billing actions,
impersonation cannot redirect, System Config depends on a config API that
may not exist, and several actions are intentionally disabled with
explanations pointing at the main app.

---

# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see ![Final Live Verification](/Users/sunnythakur/.gemini/antigravity/brain/a9915ab8-6546-4474-8edd-36829fc68c9f/superadmin_final_clean_verified_success_1775410478175.webp)

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.
