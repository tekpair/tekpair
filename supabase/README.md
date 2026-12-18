# Tekpair residential visits

The static site serves `/home-tech/`, `/home-tech/terms/` and `/admin/`. Keep the repository root as the web root, including `.nojekyll` and the shared price module at `supabase/functions/_shared/residential.mjs`. The server runs as a Supabase Edge Function. Store secrets in Supabase only. GitHub Pages serves files from this repository publicly.

## Set up a sandbox first

1. Confirm the Supabase project and update the public endpoint in `home-tech/api.js` if it differs from the earlier Tekpair project. Use an isolated test project and a test site origin for sandbox payments. Check that the project has the standard Auth and Data API services and that the function has `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.
2. Apply `migrations/202612180001_residential.sql` in the project's SQL editor. The new residential calendar is independent of the retired booking system. Check for outstanding appointments on any earlier calendar before opening availability.
3. Provision confirmed Supabase Auth users for staff. Use the Auth Admin API or the SQL editor to merge `{"residential_admin":true}` into each authorized user's `raw_app_meta_data`. For example, bind the staff member's verified UUID in the following statement. The server rechecks this permission for each staff request.

```sql
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
  || '{"residential_admin":true}'::jsonb
where id = '<authorized-user-uuid>'::uuid and email_confirmed_at is not null;
```

4. Configure Edge Function secrets using the table below. Deploy from the repository root with `supabase functions deploy residential --project-ref <project-ref>`. The function accepts public requests, verifies staff access tokens itself, and checks Square and scheduler calls separately. The function setting in `supabase/config.toml` is required.
5. In Square Developer, subscribe to `payment.created`, `payment.updated`, `invoice.payment_made`, `invoice.updated` and `invoice.refunded`. The exact notification URL is `https://<project-ref>.supabase.co/functions/v1/residential?mode=square`. Set the corresponding signature key in Supabase. The handler verifies the signature over this URL and the unmodified request body, then checks payment state with Square. [Square webhooks](https://developer.squareup.com/docs/webhooks/step3validate)
6. In Supabase Vault set `residential_project_url` to the project URL without a trailing slash and `residential_cron_secret` to the value of `BOOKING_CRON_SECRET`. Run `schedule.sql` in the SQL editor and check the scheduled job runs every minute. This step enables expiry, reconciliation and retries even if visitors close the checkout window. [Supabase scheduling](https://supabase.com/docs/guides/functions/schedule-functions)

## Function settings

| Secret | Value |
| --- | --- |
| `SITE_URL` | Exact site origin without a trailing slash. Defaults to `https://tekpair.com`. |
| `VISIT_TIMES` | Comma-separated start times offered each day, in 24-hour Eastern time. Example for testing only — `09:00,10:00,11:30,12:30,15:00,17:30,20:00,20:30`. |
| `TRAVEL_ORIGIN` | Dispatch address in Cohoes. Defaults to `Cohoes, NY`. |
| `GOOGLE_MAPS_KEY` | Server API key with Geocoding and Routes enabled. The estimate uses one-way driving distance rounded to hundredths of a mile. The household key is a hash of the verified destination place ID. [Routes API](https://developers.google.com/maps/documentation/routes/compute_route_directions) |
| `TAX_BPS_BY_ZIP` | JSON object of approved rates in basis points by ZIP. Each ZIP can have a rate or an object with service, category and default rates. A top-level default is optional. For example, `{"12047":{"default":0,"New Windows Computer Setup":800}}` is illustrative test data. Unknown rates block checkout. The rate applies to the discounted visit including surcharges and travel, before deposit credit. Verify the applicable rules for the service area before launch. |
| `SQUARE_ENVIRONMENT` | Defaults to `sandbox`. Use `production` with the live location, token and matching webhook subscription. Keep sandbox and live booking records in separate projects. |
| `SQUARE_ACCESS_TOKEN`, `SQUARE_LOCATION_ID` | Active US merchant location in Eastern time, with Checkout, Orders, Customers, Payments, Refunds and Invoices access. |
| `SQUARE_SIGNATURE_KEY` | Signing key for this Square webhook subscription. |
| `RESEND_API_KEY` | Resend API key with a verified sending domain. |
| `BOOKING_FROM`, `STAFF_EMAIL` | Default sender `Tekpair <connor@tekpair.com>` and staff/contact address `connor@tekpair.com`. Use a controlled inbox in the sandbox. |
| `QUOTE_SECRET`, `BOOKING_CRON_SECRET` | Two separate random secrets of at least 32 bytes each, for signing estimates and authenticating scheduled requests. |

## Visit lifecycle

- A quote expires after 30 minutes or at Eastern midnight. PostgreSQL reserves the 90-minute visit and 60-minute buffer together. Checkout holds last 15 minutes, staff invitations 30 minutes, both capped at the appointment start. Invitations require the customer's own terms acceptance and payment.
- A verified $35 deposit on a self-service request goes to staff for review. A staff invitation includes approval. Late payments and requests still awaiting approval at the visit start trigger a refund. A late reschedule requires a documented exception.
- On confirmation, Square gets a draft with an itemized deposit credit. Date-only changes update it in place. If pricing changes, the function replaces the draft because Square locks order amounts. The explicit sales-tax line preserves tax before the credit. Reconcile this line separately in Square tax reports. Staff should make visit changes through the panel. [Square Invoices API](https://developer.squareup.com/docs/invoices-api/overview)
- Enter approved extra labor in total half-hour units with a reason. Mark the visit complete after checking the estimate. This publishes the invoice for payment at completion with a due date of the next calendar day.
- Check errors in the staff panel, Supabase function logs and the relevant provider dashboard. Retry synchronization on the existing visit after resolving the issue. The worker reuses the payment, invoice and email keys for that revision. [Resend idempotency](https://resend.com/docs/dashboard/emails/idempotency-keys)

## Verification

Run `node --test tests/*.test.mjs` with Node 24 and `deno check supabase/functions/residential/index.ts`. Run `tests/residential.sql` in a migrated test database. It rolls back its test records. Before enabling live checkout, exercise a sandbox visit with two browsers competing for one time, a declined payment, approval, a reschedule, a labor change, completion and an invoice payment. Verify the resulting emails and Square balance. Use a second visit to verify cancellation and refund.
