# MSRM Mobile — the one staff app (Expo)

Canonical mobile app for **all staff roles**. There is a single login
(email or phone + password → `POST /auth/login`); the server-assigned role
decides the landing screen and navigation (`src/lib/roles.js`):

| Role (server) | Lands on | Bottom tabs |
|---|---|---|
| `owner`, `super_admin` | Owner home | POS tabs via “Open POS” |
| `manager` | POS dashboard | Dashboard, Tables, Orders, Menu, Inventory, More (+ Owner Dashboard in More) |
| `cashier` | POS dashboard | Dashboard, Tables, Orders, Menu, Inventory, More |
| `waiter` | Tables | Tables, Orders, Menu, More |
| `kitchen_staff` | Kitchen (KOT) | Kitchen, Orders, More |
| `delivery_boy` | Delivery orders | Delivery, Orders, More |

There is **no customer login** and no mode picker in this app. Customers
only use QR guest ordering in the web frontend (`frontend/` route `/order`,
with guest order status + pay-at-table). The standalone `customer-ui/` and
`kitchen/` apps are deprecated duplicates — see their `DEPRECATED.md`.

Design tokens (`src/constants/colors.js`) mirror the web POS theme
(slate + blue-600 `#2563eb`, tenant brand colour applied at runtime).

## Core flows (all real APIs, no fake success)

- Login / forgot-password email · role landing · owner-surface guard
- Dashboard (`/dashboard/summary`), tables (status/covers/waiter/merge),
  POS punch (`/orders/punch-kot`, offline queue → `/orders/sync`),
  kitchen KOT bump (`/kitchen/kots…`), billing cash/UPI-QR/card
  (`/orders/:id/bill` + `/payment`; UPI QR needs outlet `upi_vpa` in web
  Settings, otherwise the screen says so), reports summary, inventory +
  low-stock, staff list + today's attendance + self clock-in/out.

## Deferred (known, not hidden)

- Push notifications: token registration exists; needs EAS project +
  store credentials to deliver (no spend/account yet).
- Offline depth: order queue + menu/table cache exist; billing, KOT bump
  and staff actions are online-only and error honestly offline.
- Bluetooth thermal printing: not implemented — print returns an honest
  failure; AirPrint/system print works.
- Store build (EAS/Play/App Store), app display name/bundle id rename —
  name decision on hold.
- Clocking other staff in/out: server only clocks the signed-in user;
  manager-side attendance correction needs a backend endpoint.
