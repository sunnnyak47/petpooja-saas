# DEPRECATED — do not build new features here

Canonical kitchen display is the web frontend KDS
(`frontend/src/pages/KitchenDisplayPage.jsx`, route `/kitchen`, with login,
station routing, preparing/ready/serve) and the mobile app's Kitchen tab
(`mobile/app/(tabs)/kot.jsx`) for kitchen-staff logins.

This standalone app has no login (it borrows a same-origin token) and is a
weaker duplicate. It is kept only because the root `Dockerfile` still
builds it into `public/kitchen`. Removal checklist:

1. Remove the `kitchen-build` stage + `public/kitchen` copy from `Dockerfile`.
2. Confirm no outlet uses the standalone kitchen URL/domain.
3. Delete this folder + its Vercel project.
