---
trigger: model_decision
description: Apply when editing branch-to-central sync logic in sync.service.js or offline queue handling.
---

# Elwazeer Branch-to-Central Sync Invariants

1. **Never match `create` operations by local `id`**: Branch SQLite `id`s collide with Central PostgreSQL `id`s. Match `create` operations strictly by `offline_uuid`; only use `id` fallback for `update`/`edit_order` when `offline_uuid` is absent.
2. **Preserve `pending_sync = 1` records during catalog pull**: `importCatalogIntoBranch` must never overwrite or delete local `orders`, `rentals`, or `customer_wallet_transactions` that are still `pending_sync = 1` or queued in `sync_queue`.
3. **Transient errors must not burn retry attempts**: Network errors (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EHOSTUNREACH`, `ENETUNREACH`) and transient HTTP statuses (`408`, `429`, `502`, `503`, `504`) must pause the batch without incrementing `attempts` toward `dead_letter`.
