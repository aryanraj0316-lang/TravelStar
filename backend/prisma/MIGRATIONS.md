# Migrations

## Workflow

- Local development: change `schema.prisma`, then `npx prisma migrate dev --name <description>`. This generates and applies a migration and regenerates the client.
- CI/CD and production: `npx prisma migrate deploy`. Non-interactive, applies only pending migrations, never prompts.
- Never run `prisma db push` again outside a throwaway local experiment — it doesn't produce a migration file, so it's invisible to every other environment and to rollback.

## Render backend settings

Set the backend service's Root Directory to `backend` (the repository's
`render.yaml` configures the frontend separately).

The existing backend service uses Docker. Keep these settings:

- Dockerfile Path: `./Dockerfile` (relative to `backend`)
- Docker Build Context Directory: `.` (relative to `backend`)
- Docker Command: leave blank to use the Dockerfile's `node dist/server.js`
- Health Check Path: `/ready`

Docker services use the Dockerfile instead of Build Command and Start Command
fields. This Dockerfile runs `npm ci`, whose `postinstall` runs `prisma generate`,
then compiles the backend. The server runs `prisma migrate deploy` before
accepting traffic. Keep `AUTO_MIGRATE=true` (the default when unset).
If another migration holds Prisma's advisory lock, startup retries after
2, 5, and 10 seconds; it still refuses traffic if the retries fail.
See [Render's Docker guide](https://render.com/docs/docker).

For a separate Render service using the native Node runtime, use:

- Build Command: `npm ci --include=dev && npx prisma generate && npm run build`
- Start Command: `npx prisma migrate deploy && npm start`

Copy `DATABASE_URL` and `DIRECT_URL` from `backend/.env` into the backend
service's environment. `DATABASE_URL` uses `pooled.db.prisma.io` for API
traffic; `DIRECT_URL` uses `db.prisma.io` for migrations. Both URLs use the
same database and credentials, as shown in `.env.example` and the
[Prisma connection guide](https://www.prisma.io/docs/postgres/database/connecting-to-your-database).
Also set `NODE_ENV=production` and a strong `JWT_SECRET` (at least 32 characters).
Do not commit `.env` or connection credentials. Use `/ready` for the health check.

The startup migration check is a no-op when no migrations are pending.

## Rollback

Prisma has no automatic "undo" for an applied migration. To roll back:

1. Write a new migration that reverses the change (e.g. if migration N added a column, migration N+1 drops it). This keeps the migration history linear and matches what every other environment will do when it deploys.
2. For a change that already lost data by the time the problem is noticed (e.g. a dropped column), the only real rollback is restoring from a backup taken before the migration ran — see the backup/restore runbook (Phase 11). A forward-fixing migration cannot recover data that a prior migration already deleted.
3. If a migration fails partway through in production, `prisma migrate deploy` will refuse to continue until it's resolved: fix the underlying issue, then either edit the migration and re-deploy (if it never partially applied) or run `prisma migrate resolve --rolled-back <name>` / `--applied <name>` depending on whether its statements actually took effect, matching what really happened in the database.

## This project's history

- `000000000000_baseline` — the schema as it stood before Phase 4, baselined with `prisma migrate diff --from-empty` and marked applied via `prisma migrate resolve` (the database already had this schema from earlier `db push` usage, so the migration was never executed — only recorded).
- `000000000001_phase4_data_layer` — money columns to `Decimal(12,2)`, free-form strings to enums, missing indexes, referential integrity fixes, and the `availableSeats >= 0` check constraint. Hand-edited from the raw `prisma migrate diff` output to convert existing column data with `USING` casts instead of the default drop-and-recreate, which would have silently discarded the live Alert/MonsoonAdvisory content — see the migration file's header comment.
- `000000000002_notification_read` — per-user read state for broadcast notifications (§5.8).
- `000000000003_group_member_user_index_and_default_drift` — the missing `GroupMember.userId` index (§4.3) plus unrelated DB-level `updatedAt` default drift Prisma detected against an earlier `db push` state.
