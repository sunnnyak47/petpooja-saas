# DEPRECATED — do not build new features here

Canonical customer QR ordering is the web frontend page
`frontend/src/pages/CustomerOrderPage.jsx` (route `/order`), which has
guest order-status tracking and pay-at-table. POS/mobile QR generators
already emit `…/#/order?outlet=…&table=…` URLs for that page.

This standalone app is the older, weaker copy (no status, no payment).
It is kept only because the backend table-QR default
(`CUSTOMER_UI_URL`, fallback in `backend/src/modules/orders/table.service.js`)
may still point printed QRs at its domain. Removal checklist:

1. Set `CUSTOMER_UI_URL` to the frontend `/order` URL in production env
   (or change the code fallback) and reprint/verify table QRs.
2. Confirm no live QR codes resolve to this app's domain.
3. Delete this folder + its Vercel project.
