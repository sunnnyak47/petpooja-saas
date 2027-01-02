# kitchen — DEPRECATED standalone KDS

**Canonical kitchen display is the in-frontend KDS**:
`frontend/src/pages/KitchenDisplayPage.jsx`, route `/kitchen` in the main
web app (login, station routing, preparing/ready/serve, offline support).

This standalone app is kept (not deleted) because the Docker image still
builds it to `public/kitchen`. Do not add features here.

Known limits of this copy: no login screen (needs an `accessToken` already
in same-origin `localStorage` from the POS), no accept/preparing step,
no polling fallback if the socket drops. Completing a ticket with items
not marked ready asks for confirmation, because the backend complete
endpoint force-serves the whole ticket.
