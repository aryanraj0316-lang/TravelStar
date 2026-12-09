# Demo Mode media security

## Delivery

Managed local uploads and object-storage images/videos in API display responses
use `/api/v1/media/read` with a short-lived, scoped media ticket. The ticket is
a bearer credential for that file; it is not a user login or an admin session.
Treat it as sensitive. Do not record query strings in proxy access logs.

Each download checks current entity restrictions, the viewer account, privacy,
membership, blocks and moderation. Revocation does not wait for ticket expiry.
Admin tickets expire no later than their portal session and are invalidated by
portal credential rotation. They contain no portal bearer credentials.

The server streams files and video byte ranges without redirecting to storage.
Responses use `no-store`. Legacy `/uploads` URLs are now served only if their
linked records remain visible anonymously. Unattached uploads are owner-only.
Private chat attachments also check Demo Mode on every download.

## Object storage rollout

The API cannot make a third-party URL private. Before restricting uploaded
media, disable anonymous reads on the object bucket, its public development
hostname, custom domains and CDN routes, and purge existing CDN caches. Preserve
the configured S3 credentials' GetObject and PutObject permissions. Configure
`MEDIA_PUBLIC_BASE_URL` as the externally reachable **API** origin.

Keep `OBJECT_STORAGE_PUBLIC_URL_BASE` as the canonical origin for existing
database media references, even after its public delivery is disabled. The API
uses those references to locate objects through authenticated S3 requests.
Upload destinations remain stable; display URLs receive temporary tickets.

The admin save operation checks referenced origins anonymously, with redirects
disabled, and rejects publicly readable or unverifiable sources. External
images must be replaced with managed private uploads before their records can
be restricted. Subsequent media edits on restricted records are checked too.
Startup checks existing restrictions before accepting traffic. This deliberately
prevents a new deployment from silently exposing existing restricted assets.

Files copied, downloaded or cached before restriction cannot be revoked from
someone else's device. If the bucket or CDN is made public again after rollout,
the provider can serve copies outside this application's authorization layer.
Provider policies and proxy/CDN logging must therefore be verified in the actual
deployment; local tests do not establish those external settings.

## Verification

The isolated PostgreSQL instance is `127.0.0.1:55439`. Never point destructive
integration tests at the normal application database. In PowerShell, from
`backend`, set `DATABASE_URL` and `DIRECT_URL` to the isolated database, apply
`prisma migrate deploy`, then run:

```powershell
npm test -- --runInBand tests/demo-visibility-e2e.test.ts tests/media-access.test.ts tests/demo-visibility.test.ts tests/privacy-boundaries.test.ts tests/privacy-storage.test.ts tests/privacy-worker.test.ts tests/auth-security.test.ts tests/socket-security.test.ts
```

These exercise multiple entity types, public and allowlisted visibility,
direct requests, rejected booking, revocation/restoration, private trip media,
old copied media URLs, expired/tampered tickets, removed accounts, attachment
access, admin access and concurrent changes. Storage-origin privacy statuses
and S3 streaming are mocked; local-file and API authorization checks use the
real isolated database. No remote bucket policy is changed by this suite.

The existing attachment-retention SQL migration already defines `attachedAt`.
The Prisma schema now includes that column and its index. This correction adds
no new SQL migration. Twilio settings remain optional; no SMS flow is enabled.
