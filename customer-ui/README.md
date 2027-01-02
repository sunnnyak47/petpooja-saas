# customer-ui — DEPRECATED standalone QR ordering

**Canonical QR ordering is the in-frontend page**: `frontend/src/pages/CustomerOrderPage.jsx`,
route `/order` in the main web app. New QR codes should point there.

This standalone app is kept (not deleted) only because the backend
`getTableQR` default domain and any already-printed QRs may still resolve
here. Do not add features here; fix QR ordering in the frontend page.

Known limits of this copy: no live order status, no payment, no
variants/addons, no search. The success screen says so honestly.
A link without `?outlet=&table=` shows an error — there is no test-table
fallback.
