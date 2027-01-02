# Prisma migrations

| Migration | What |
|---|---|
| `0_init/` | Schema as it existed in production before migrations were adopted. Never executed on prod — only marked applied. |
| `20260926000001_add_push_tokens/` | Expo push-token registry. |
| `20270102000000_launch_batches_1_9/` | Everything launch batches 1-9 added (refunds, guest invoices, inventory deductions, analytics events, tip/refund/GST columns, hot-path indexes). Additive and idempotent, because boot-time ensure-DDL in `src/app.js` may have created some of it already. |

One-time production step (see `../MIGRATION_BASELINE.md`), after a backup:

```bash
npx prisma migrate resolve --applied 0_init
```

After that every deploy runs `prisma migrate deploy`. Ship each schema change as
a new migration in the same PR (`npx prisma migrate dev --name <change>`), and
never run `prisma db push` against production.
