# PQ Tutor local configuration

The preview is now served by a Node.js backend. It uses Node's built-in SQLite module and has no npm package dependencies. Use Node.js 24 or newer.

## Create a tutor/admin test account

There is no default administrator account. Create the first admin either from the one-time `Set up the first tutor/admin account` link on the sign-in page while the local preview has no admin yet, or create one from PowerShell with:

```powershell
node .\server.js --create-admin
```

The website setup form asks for an admin name, email, and a password of at least 14 characters, then signs the new admin in and opens the tutor dashboard. It is disabled as soon as the first admin account exists. The command-line setup asks for an email and a password without displaying the password as you type. Use test credentials and do not put real learner information into this sample application. Admin passwords must contain at least 14 characters. Run the command again for each additional staff account; there is no public admin registration route.

## Start locally

```powershell
$env:PQ_EMAIL_PROVIDER = 'preview'
node .\server.js
```

Open `http://127.0.0.1:3000`. Register a test learner account in the browser. It will start as pending. Sign out and sign in as the admin account to assign that test learner a grade and an access end date.

## Learner registration details

The learner registration form records a requested grade, one or more grade-appropriate subjects, enrollment type, and parent/guardian name, relationship, phone, and optional email. The new information is not returned by learner or public APIs. Only the authenticated tutor/admin learner-management endpoint returns guardian contact details. The learner’s requested grade is separate from the approved grade assigned by staff.

On SQLite, the server runs idempotent additive `ALTER TABLE` migrations at startup. Existing accounts and login hashes are preserved; legacy rows receive safe empty/default values for the new registration-only fields. Back up `data/pq-tutor.sqlite` before starting the updated app.

If you explicitly run the app against an existing remote database, apply its matching additive migration before starting the updated app:

- PostgreSQL: `migrations/postgres/002-learner-registration-details.sql` (safe to run more than once).
- Turso/libSQL: run `npm.cmd run migrate:turso:learner-registration`. The command checks the `users` table and adds only missing columns from `migrations/turso/002-learner-registration-details.sql`; it is safe to repeat and preserves existing rows.

The migration is not run automatically when the app starts against a remote database. Apply it to the intended Turso database from the project folder, confirm the command reports `applied: true`, then restart the Turso preview. SQLite remains the default.

## Update visibility and migration

Updates have two audiences. **General** updates are public and appear on the public Updates page and in approved learner accounts. **Grade-specific** updates are available only to approved learners whose assigned grade matches; an optional subject selection further limits visibility to learners with that saved subject. Grades 8–9 only match Mathematics, while Grades 10–12 can match Mathematics and Physical Sciences. A learner with no saved subjects receives grade-wide updates, but no subject-targeted updates.

SQLite remains the default and applies the additive, version 4 update-audience migration at startup. Existing notices with the known legacy `learners_parents` audience are mapped by their existing `grade`: no grade becomes General/public, and a grade becomes Grade-specific for that grade. Existing records with an unrecognized audience are made drafts and held for admin review; they are not exposed publicly or to learners.

For an already-prepared remote database, apply the matching migration before starting the updated app with that driver:

- PostgreSQL: run `migrations/postgres/003-update-audiences.sql` in the intended database. It adds the audience fields and records migration version 4.
- Turso/libSQL: from the project folder run `npm.cmd run migrate:turso:updates`. It adds only missing columns, migrates recognized legacy audiences, places uncertain audiences in private drafts, and records migration version 4. The command reports counts of added columns only; it does not print notice text.

The app does not change database selection or automatically migrate remote databases. Keep SQLite as the default unless you explicitly select another driver. Back up SQLite before its next startup so its automatic migration can run; do not use the migration command against a different database than intended.
## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PQ_HOST` | `127.0.0.1` | Interface the local server binds to. |
| `PQ_PORT` / `PORT` | `3000` | HTTP port. `PQ_PORT` takes precedence; hosted services can use their standard `PORT` variable. |
| `PQ_DATABASE_PATH` | `data/pq-tutor.sqlite` | SQLite database file. Keep this file private and out of source control. |
| `PQ_DATABASE_DRIVER` | `sqlite` | Select `sqlite` (default), `postgres`, or `turso`. PostgreSQL requires `DATABASE_URL`; Turso requires `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. Both remote options require a complete PQ Tutor schema first. |
| `DATABASE_URL` | unset | PostgreSQL connection URL read only by the server process. Keep the real URL in a private environment setting; do not commit it or expose it to browser code. |
| `DATABASE_SSL_CA_FILE` | unset | Optional local path to the Supabase root CA certificate. The PostgreSQL tools and app adapter validate the certificate chain and hostname using this CA. |
| `TURSO_DATABASE_URL` | unset | Server-only Turso URL used when `PQ_DATABASE_DRIVER=turso` is explicitly selected. |
| `TURSO_AUTH_TOKEN` | unset | Server-only token used by the optional asynchronous Turso adapter and read-only tools. Keep it in ignored `.env`; never commit it or put it in browser code. |
| `PQ_COOKIE_SECURE` | unset | Set to `1` only when HTTPS is configured in front of the app, so session cookies require HTTPS. |
| `PQ_EMAIL_PROVIDER` | `disabled` | Set to `preview` for local-only test codes, or `resend` to enable real code delivery. |
| `PQ_RESEND_API_KEY` | unset | Resend API key; required only with `PQ_EMAIL_PROVIDER=resend`. Keep it in the server environment, never in browser code or source control. |
| `PQ_EMAIL_FROM` | unset | Verified sender, e.g. `PQ Tutor <accounts@example.org>`; required only with Resend. |
| `PQ_OPPORTUNITY_SCHEDULER` | `0` | Set to `1` to enable the in-process twice-weekly discovery check. Use only with one persistent app process; otherwise use the platform scheduler command below. |
| `PQ_OPPORTUNITY_RUN_DAYS` | `1,4` | ISO weekday numbers in Africa/Johannesburg time (1 Monday through 7 Sunday). Defaults to Monday and Thursday. |
| `PQ_OPPORTUNITY_RUN_TIME` | `06:00` | Local scheduled check time in 24-hour `HH:MM`, Africa/Johannesburg. |
| `PQ_OPPORTUNITY_REMINDER_DAYS` | `7,30` | Comma-separated closing reminder windows, in days; positive whole days up to 90. |
| `FIRECRAWL_API_KEY` | unset | Optional Firecrawl key used only by the Node.js server for admin-configured official-domain discovery. Keep it in the host's private environment settings; never place it in browser code or commit a real value. |

The bootstrap command can also read `PQ_ADMIN_EMAIL` and `PQ_ADMIN_PASSWORD` from the process environment when a non-interactive setup is needed. Remove those variables after the one-time command.

### Read-only Turso connection preflight

The app supports SQLite (default), the prepared PostgreSQL adapter, and an optional Turso adapter. Turso uses the server-only `@tursodatabase/serverless` client through asynchronous database calls and a bounded pool of eight clients. Independent learner/admin overview reads run concurrently through that pool; SQLite remains synchronous and unchanged. This is an initial performance improvement, not evidence of production readiness: Turso app behavior, permissions, transactions, upload handling, and concurrent quiz submissions have not been load-tested. Do not assume capacity for 50 simultaneous learners until staging journeys and a realistic load test are completed. See the official [Turso TypeScript SDK reference](https://docs.turso.tech/sdk/ts/reference).

To check that a local Turso URL/token can connect without changing data, set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in the ignored `.env`, then run:

```powershell
npm.cmd run preflight:turso
```

This runs a bounded, read-only query and reports only connection status and names/count of tables. It never prints credentials or row data. A successful preflight does not mean the website is running on Turso, and it does not create a schema or import SQLite records. The Turso app driver checks for the complete PQ Tutor schema and fails closed if tables are missing; it does not create tables or import data automatically. Keep `PQ_DATABASE_DRIVER=sqlite` until the Turso app adapter has been staged and verified separately.

### Apply the schema to an empty Turso database

The explicit schema command reads the local SQLite file in read-only mode and copies only its current tables, indexes, and trigger definitions. It requires the full expected 22-table SQLite schema, verifies the Turso target is empty except for Turso's internal MVCC table, and does not copy any rows. First preview:

```powershell
npm.cmd run schema:turso:preview
```

After reviewing the summary, schema-only application is available with:

```powershell
npm.cmd run schema:turso:apply
```

The application does not set or change `PQ_DATABASE_DRIVER`; keep it at `sqlite`. Schema creation does not migrate SQLite data. Do not import accounts or feature records until a separate import plan is reviewed.

Turso staging status (2026-11-22): the prepared schema was verified and a sample SQLite snapshot was imported into the configured Turso database. The import verified matching content digests and row counts across all 18 app tables, with zero foreign-key violations. It copied two test accounts (one admin and one learner) plus sample feature records; it intentionally did not copy the SQLite session or password-reset-code rows. A verified SQLite backup is stored outside the repository at `C:\Users\User\Documents\Codex\PQ-Tutor-migration-backups\pq-tutor-turso-staging-20261122-001.sqlite`. The website still defaults to SQLite; this is a staging data copy, not a cutover.

### Optional asynchronous Turso app preview

The Turso adapter was refactored to use asynchronous calls so remote database waits do not block Node's request event loop. Install the project dependencies, keep the SQLite `PQ_DATABASE_DRIVER=sqlite` setting in `.env`, then start the unchanged default app with `node --env-file=.env .\server.js`. To preview Turso separately, stop the app and run the following in PowerShell; this selects Turso for that process only and leaves `.env` and SQLite's default unchanged:

```powershell
$env:PQ_DATABASE_DRIVER = 'turso'
$env:PQ_PORT = '3001'
node --env-file=.env .\server.js
```

Open `http://127.0.0.1:3001`. The Turso preview now contains the copied test admin and learner accounts and sample feature records. The adapter fails at startup if the expected schema is missing. It does not sync later SQLite changes or select Turso persistently. To return to SQLite, stop the process and start `node --env-file=.env .\server.js` again (or set `$env:PQ_DATABASE_DRIVER = 'sqlite'` explicitly). Before putting Turso into service, verify sign-in and permissions for each role, quizzes, resources, transactions, schedules, discovery, file uploads, and private marks, then load-test concurrent submissions.

### Import a SQLite snapshot to the Turso staging database

The one-time importer is separate from app startup and writes only to the configured Turso database. It requires the expected 22-table schema and an empty app database. It preserves account IDs and password hashes plus the app's feature records, but deliberately leaves `sessions` and `password_reset_codes` empty so copied browser sessions and one-time reset codes cannot remain valid. It writes table-by-table, records a source fingerprint and progress in `pq_turso_import_state`, verifies row counts, content digests, and foreign keys, and refuses a different snapshot or untracked existing app data. Keep the app stopped during import. The progress table is importer metadata and is ignored by schema-shape comparison.

Create a new verified backup outside the repository, then pass that backup to the importer. It never prints account details, password hashes, session values, or row data:

```powershell
node .\scripts\backup-sqlite.js .\data\pq-tutor.sqlite C:\path\outside\the\repo\pq-tutor-turso-YYYYMMDD-HHMMSS.sqlite
npm.cmd run db:turso:import -- C:\path\outside\the\repo\pq-tutor-turso-YYYYMMDD-HHMMSS.sqlite
```

Only proceed if the importer reports `imported: true`, matching table counts, and zero foreign-key violations. A repeat using the same completed snapshot is read-only and reports `alreadyImported: true`. Afterward, test the existing admin and sample learner passwords on port 3001. Do not set `PQ_DATABASE_DRIVER=turso` in `.env`; select it only in the preview process. SQLite stays the default and its local file is not changed by this import.

Password reset delivery is disabled by default. For local code testing, start with `PQ_EMAIL_PROVIDER=preview`; codes appear on screen and no email is sent. Preview codes are available only when the server binds to localhost and `NODE_ENV` is not `production`.

To enable Resend delivery:

1. Create a Resend account and verify a domain you control. Add the DNS records Resend provides for that domain.
2. Create a Resend API key. Keep it private.
3. Copy `.env.example` to `.env`, then replace the API key placeholder and set `PQ_EMAIL_FROM` to an address on the verified domain.
4. Stop the current server and run `npm run start:configured` from `outputs`.
5. Request a password reset for a test learner account and verify delivery before enabling learner use.

The free transactional plan currently includes 3,000 emails per month with a 100-per-day limit; each password reset message counts as one email. Check [Resend pricing](https://resend.com/pricing) for current limits. `.env` is ignored by Git; never add API keys to browser code or commit `.env`. No provider credentials are configured in this preview, and it has not sent real email.

## Learning library, schedules, updates, and opportunities

- Staff can add textbook or past-paper PDFs and MP4/WebM videos (up to 50 MB), or link to an HTTPS resource. Uploaded files are stored under `data/uploads` beside the SQLite database and are served only through authenticated, role-checked routes. Back up and protect that folder with the database.
- Library entries are categorized by grade, subject, and topic. Grades 8–9 support Mathematics; Grades 10–12 support Mathematics and Physical Sciences. Learners only receive published entries for their assigned grade.
- Public schedule entries, published updates, and published opportunity listings are loaded from SQLite. Opportunity records support bursary, university, college, learnership, apprenticeship, internship, and Grade 12 certification categories. Staff can create, edit, publish, archive (closed/expired), or delete listings. Draft, pending-review, closed, and expired listings stay out of the public API.
- Opportunity fields include provider, summary, eligibility, grade/study level, application and source URLs, optional opening/closing dates, optional SAST closing time, last-checked date, status, and sample marker. Use HTTPS URLs and ISO `YYYY-MM-DD` dates. A missing closing date is stored as null and displayed as “Deadline not listed”; staff should verify it before publishing. The app never infers a deadline from a feed publication date.
- Admins configure authorized RSS, Atom, public JSON feeds/API URLs, official webpages with JSON-LD, and Firecrawl domains from Admin → Opportunities. A Firecrawl source must be an official provider's HTTPS domain root and remain marked as a direct provider; these admin-managed source rows form the search allowlist. Firecrawl Search receives only the configured domain via `includeDomains`; the server rechecks each result hostname, resolves the public URL, checks its path against `robots.txt`, and only then asks Firecrawl to extract structured fields from that candidate page. Source pages outside the configured domain and application links outside all enabled, allowlisted official domains (including third-party listing sites) are rejected or omitted for review. Firecrawl listings are always created as `pending_review`; no Firecrawl result is published automatically. Missing fields stay blank and get an explicit review reason. Missing dates are never inferred and display as “Deadline not listed.” Staff confirm access terms individually for manual sources or once for the enabled providers in the curated starter pack. RSS/Atom/JSON/JSON-LD import behavior remains unchanged.
- Admins can use **Add official sources** to add the curated starter pack in one action: Funza Lushaka, North West Provincial Government, Free State Health, LH Marthinusen, and Standard Bank. An admin confirmation is required before those sources are enabled. NSFAS is included as a paused source only because its published website terms restrict copying or distributing site content; obtain permission or confirm applicable reuse rights before enabling it. The starter pack skips URLs already configured. At the time this pack was prepared, the enabled providers' relevant public pages were not disallowed by their robots rules; robots rules do not replace the admin's responsibility to review provider terms.
- Firecrawl calls use the official `/v2/search` and `/v2/scrape` endpoints with server-side Bearer authentication. If `FIRECRAWL_API_KEY` is missing, invalid, rate-limited, or out of credits, the configured source records a safe error and other feeds continue. The key is never returned to the browser or written to logs. The current integration has not been verified against a live Firecrawl account until a valid key is configured and an admin runs **Check sources now**.
- For local use, copy `.env.example` to `.env`, set `FIRECRAWL_API_KEY` privately, then start with `node --env-file=.env server.js` (or `npm run start:configured`). Add an official domain in Admin → Opportunities, choose **Firecrawl official-domain search**, select its default category, confirm the source's automated-access terms, and keep the direct-provider control checked. Use **Check sources now** to run it manually. `.env` is excluded by `.gitignore`; never paste the key into the admin form or commit it.
- For deployment, set `FIRECRAWL_API_KEY` in the hosting provider's encrypted/private environment-variable settings for both the web process and whichever persistent scheduled process runs discovery. Do not include it in deployment source files or client build variables. The existing twice-weekly scheduler remains unchanged; each scheduled invocation uses the same key and SQLite database. Confirm the scheduler process has the variable before expecting Firecrawl checks to succeed.
- The project database is configured with the JubaJobs Scholarships and Training JSON feed: `https://jubajobs.com/feed/opportunities?format=json`. JubaJobs' public partner page offers its free scholarships/training feed for use on other sites with a link back, and its `robots.txt` allows the feed path. This is an aggregator, not a primary provider; its imported listings are therefore routed to admin review when a direct provider application link or eligibility is absent. The feed includes opportunities outside South Africa and category types the PQ Tutor importer does not support; unsupported types are skipped. Keep the source link visible and verify South African relevance and the original provider details before publishing.
- Duplicate checks compare normalized application URLs, then title/provider similarity. Exact automatic URL matches refresh existing automatic listings; matches to manual listings or likely duplicates are skipped. Each source retains last attempt, last success, and last error; a failing source does not stop other checks.
- The manual **Check sources now** action is available in Admin → Opportunities. For one persistent deployment instance, copy values from `deploy/persistent.env.example` into the host's private environment configuration. Set `PQ_OPPORTUNITY_SCHEDULER=1`, bind to `0.0.0.0`, and point `PQ_DATABASE_PATH` at the host's mounted persistent disk. The in-process schedule then checks twice weekly at 06:00 SAST Monday and Thursday. Keep exactly one scheduler-enabled app instance. The same environment sample documents the values but does not install them on a host.
- For serverless, sleeping, or multi-instance deployments, configure the host's scheduler to run `node --env-file=/path/to/pq-tutor.env server.js --discover-opportunities` twice weekly using the same persistent SQLite file as the web service. `deploy/crontab.example` shows a Linux cron example. The project's deployment files and Git configuration do not identify a hosting provider, so no provider-specific cron job or deployment environment could be configured from this workspace. Do not use ephemeral disks or separate per-instance SQLite files for an external scheduler.
- Public homepage “Closing soon” cards and listing cards derive from published database records. Reminder windows default to 7 and 30 days (`PQ_OPPORTUNITY_REMINDER_DAYS`) and compare the deadline with the current Africa/Johannesburg time. Items without a confirmed deadline or whose deadline has passed are not included.
- The update “email preview” stores and displays a local preview only. It does not select email addresses or send messages. Password reset codes use the separately configured email provider described above.

## Assessments, physical marks, and parent feedback

- Authorized staff can create grade and subject specific timed multiple-choice quizzes. Attempts are graded on the server. Learners receive no answer key, can make one attempt per quiz, resume an in-progress attempt within its original timer, and see only their own score after the quiz's configured release time. Staff can review attempts. Grade, duration, and questions are locked after an attempt exists; create a new quiz to change those settings.
- Physical test marks are stored in a separate table from online quiz attempts. Only tutor/admin API routes can enter, list, delete, or report on these marks. Learner APIs do not include them. Staff reports support learner, grade, subject, and date range filters, with percentage trends over time. The sample database contains no learner accounts or physical marks.
- Parent requests and complaints are fully anonymous. The form does not request a name, email, phone number, learner account, or optional contact method; the feedback table stores only category, message, status, and submission time. It does not store network addresses or associate a submission with a signed-in account. The form asks parents not to include identifying details in the message. A process-wide limit of 30 submissions per minute reduces simple spam without tracking senders. Only authorized staff can read or update submissions.

## Access rules in this version

- Public registration creates a learner account with `pending` status, no grade, and no access end date.
- A tutor/admin must approve the account and assign a Grade 8–12 level and a future access end date. The date should reflect the learner's expected completion of Grade 12 and can be changed later by staff.
- Learner API routes require an authenticated learner whose account is approved and whose end date has not passed. Responses are filtered to the learner's assigned grade and all-grade content.
- Admin API routes require an authenticated admin role. Learners cannot use those endpoints, even if they manually request an admin page or API URL.
- Staff can suspend or end access. Ended accounts cannot be restored through the current interface.
- Learners can request a six-digit password reset code sent only to the email address on their account when a provider is configured. Codes expire after 10 minutes, allow five attempts, are rate limited, and are stored as password hashes. Successful resets revoke all sessions. Local preview codes are shown on-screen only for localhost test use. Authorized admins can also reset a learner password from Learner approvals; that action revokes sessions and does not send a password by email.
- Passwords are stored using Node's scrypt password hashing. Sessions use random opaque tokens stored as hashes in SQLite, with HttpOnly and SameSite cookies and a 12-hour expiry.
- This is a local sample foundation. It does not implement email verification, password recovery delivery unless explicitly configured, production operations, or a claim of regulatory compliance. Configure and review production hosting, HTTPS, backups, account recovery, retention, and operational security before real learner use.

## Dashboard calendar and email reminders

- Calendar lives inside the existing tutor/admin and approved learner dashboards. It offers month, week, and agenda views in Africa/Johannesburg time. Existing attendance timetable entries are overlaid as labelled schedule items; the underlying timetable and public attendance page are unchanged.
- Staff can create and manage shared activities for all approved learners or selected Grades 8–12, optionally filtered by subject. The audience preview shows matching learner names and grades before saving. Learners can see only matching approved shared events and can create/edit/delete their own private study plans. Personal plans are never visible to staff or other learners.
- SQLite remains the default. Its calendar tables and guardian-consent field are added with the app's version 5 startup migration. That migration is additive and leaves existing records intact. For the optional PostgreSQL adapter, apply `migrations/postgres/004-calendar.sql` after the prior schema migrations. For Turso, run `npm.cmd run migrate:turso:calendar` from PowerShell after setting the private Turso variables in `.env`; it is safe to repeat. Remote migrations are never applied automatically by app startup.
- Learner registration offers a guardian-email consent checkbox. It defaults off. Guardians are included only if a tutor explicitly enables guardian delivery for that event and the learner account contains both a guardian email and recorded consent. Learner account email reminders are also selected per event. No email addresses are returned in calendar previews or shown to other learners.
- Calendar reminders are disabled unless `PQ_CALENDAR_REMINDER_SCHEDULER=1`. When enabled, the long-running app process checks due reminders every minute. For a safe local check, run `npm.cmd run calendar:reminders:preview`; it reports only counts and sends nothing. A host scheduler can instead invoke `node --env-file=/path/to/pq-tutor.env server.js --calendar-reminders` once per minute with the same persistent database. Timing options are at the event time, one hour before, and one day before. Delivery records have a unique event/recipient/type/reminder key and a send claim, so repeated scheduler runs do not send duplicates. Delivery is at-most-once: if the process stops during a send, staff may need to review the delivery record before any manual retry.
- Email uses the existing server-only Resend settings: `PQ_EMAIL_PROVIDER=resend`, `PQ_RESEND_API_KEY`, and `PQ_EMAIL_FROM`. For local or staging use, keep `PQ_CALENDAR_EMAIL_MODE=preview`; the admin dashboard's dry-run preview never sends and does not write delivery state. Real calendar email is guarded to production and requires `PQ_CALENDAR_EMAIL_MODE=send`, the reminder scheduler enabled, and valid Resend settings. If email is unconfigured, calendar items still appear in the app and the staff dashboard reports that delivery is unavailable.
- On a persistent single-instance host, set the two calendar variables in the host's private environment settings and keep one scheduler-enabled web process running. On a sleeping/serverless/multi-instance host, leave the in-process scheduler off and configure a host scheduler that invokes the app's reminder process once per minute with the same database and private environment. The repo does not identify a hosting provider, so a host-specific scheduler cannot be configured here. Do not run multiple independent senders against separate SQLite files. Verify the provider and sender domain, test with preview mode, and get explicit owner approval before enabling production sending.

All bundled schedules, resources, notices, and quizzes are examples. There are no seeded learner accounts or real learner marks.

## SQLite to Supabase PostgreSQL migration preparation

**SQLite remains the default and active database.** `PQ_DATABASE_DRIVER` defaults to `sqlite`, and `server.js` opens Node's built-in `node:sqlite` database at `data/pq-tutor.sqlite` (or `PQ_DATABASE_PATH` if explicitly set). Setting `PQ_DATABASE_DRIVER=postgres` selects the server-only PostgreSQL adapter, which reads `DATABASE_URL`. Setting it to `turso` selects the server-only asynchronous Turso adapter, which reads `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. Neither remote adapter creates or migrates its schema; the complete schema must exist first. Turso is still an unverified staging path; keep SQLite selected for the current app unless explicitly testing Turso in a separate process.

Start in SQLite mode (the normal current setup):

```powershell
$env:PQ_DATABASE_DRIVER = 'sqlite'
node --env-file=.env .\server.js
```

Start in PostgreSQL mode only for a prepared staging database:

```powershell
# Set PQ_DATABASE_DRIVER=postgres and DATABASE_URL privately in the ignored .env
# or the server's secret environment. Never put a connection URL in this command line.
node --env-file=.env .\server.js
```

The app continues to use its custom `users` table, scrypt password hashes, hashed sessions, and server-side role checks. It does not use Supabase Auth or browser-side Supabase access. PostgreSQL IDs and `COUNT(*)` values are converted to JavaScript numbers; stored date/time fields remain ISO/date text as in SQLite; generated IDs use PostgreSQL `RETURNING`; unique/foreign-key/check errors are normalized for existing handlers. `BEGIN IMMEDIATE` is mapped to a transaction with a users-table write lock. The compatibility adapter runs SQL on a dedicated Node worker and preserves existing synchronous database call sites; queries are serialized and each synchronous database call blocks the web-server event loop while that query completes. Treat this as a staging/low-volume bridge and evaluate performance before production use.

### What the current SQLite schema stores

The schema includes users and scrypt password hashes; hashed session tokens and password-reset codes; resources, notices, schedules and legacy quizzes; account events; opportunities and their discovery sources/runs; online quizzes and attempts; teacher-only physical marks; anonymous feedback; email previews; and the app schema migration versions. Foreign-key relationships include sessions/reset codes to users, quiz attempts to quizzes and learners, marks to learners/staff, and audit rows to users. The migration copies all columns for these tables, including password hashes and the already-hashed session/reset values, but never prints row values. Current resource rows have no stored upload file references, and no upload directory was present during the backup audit.

The current app hashes passwords with Node `scrypt` and stores only a password-hash string in `users.password_hash`. The future app adapter must continue using the same verification function and stored hash format. App sessions use opaque cookie tokens whose SHA-256 hashes are stored in `sessions`; password-reset codes are also stored as hashes. These values are migrated as database rows and never included in command output.

### Backup and restore

Use a new backup filename each time. The backup utility uses SQLite's online backup API, opens the source read-only, checks `integrity_check` and foreign keys, and prints a SHA-256 digest plus counts only. It refuses to overwrite an existing destination.

```powershell
node .\scripts\backup-sqlite.js .\data\pq-tutor.sqlite C:\path\outside\the\repo\pq-tutor-YYYYMMDD-HHMMSS.sqlite
node .\scripts\sqlite-inventory.js C:\path\outside\the\repo\pq-tutor-YYYYMMDD-HHMMSS.sqlite
```

For a restore, stop the app first. Keep the current database and any `-wal`/`-shm` sidecars by renaming them to unused recovery filenames; never delete them. The PowerShell example below uses a timestamp and checks that it will not overwrite an existing recovery file. Then copy the verified backup into the now-unused database path and start the app, confirming the database path it prints.

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$db = (Resolve-Path .\data).Path + '\pq-tutor.sqlite'
$suffix = ".before-restore-$stamp"
foreach ($file in @($db, "$db-wal", "$db-shm")) {
  if (Test-Path -LiteralPath $file) {
    $saved = "$file$suffix"
    if (Test-Path -LiteralPath $saved) { throw "Recovery file already exists: $saved" }
    Move-Item -LiteralPath $file -Destination $saved
  }
}
$backup = 'C:\path\outside\the\repo\pq-tutor-YYYYMMDD-HHMMSS.sqlite'
if (Test-Path -LiteralPath $db) { throw 'Database path is not empty; stop and inspect before restoring.' }
Copy-Item -LiteralPath $backup -Destination $db
```

Do not run that restore procedure during migration preparation. The original database must remain available until a restored app is confirmed. Keep the preparation backup outside this repository and retain the path and SHA-256 printed by the backup command separately; never commit the backup or its local path.

### Supabase connection and schema preparation

`pg` is a server-side Node.js dependency used by migration scripts and by the selectable PostgreSQL adapter. The app adapter reads `DATABASE_URL` only from the process environment, enforces TLS with certificate validation, uses one dedicated connection, and never logs the URL. The public tables in the prepared schema have row-level security enabled with no browser-facing policies. The Node server connects privately and continues to enforce learner/admin authorization itself; do not put `DATABASE_URL` or a database password in browser code.

Keep the real connection string in the ignored local `.env` file or a deployment secret manager. `.env.example` has only a blank `DATABASE_URL=` placeholder and defaults `PQ_DATABASE_DRIVER` to `sqlite`. Do not commit `.env`, paste the URL into chat, or put it in a command-line argument. In PowerShell, after setting the variable in the private local environment, the explicit migration commands are:

```powershell
node --env-file=.env .\scripts\sqlite-to-postgres.js schema
node --env-file=.env .\scripts\sqlite-to-postgres.js import C:\path\outside\the\repo\pq-tutor-YYYYMMDD-HHMMSS.sqlite
node --env-file=.env .\scripts\sqlite-to-postgres.js compare C:\path\outside\the\repo\pq-tutor-YYYYMMDD-HHMMSS.sqlite
```

For a safe, read-only staging connection check, run this PowerShell command from the project folder:

```powershell
node --env-file=.env .\scripts\postgres-preflight.js
```

Node loads `.env` into the server process without displaying its contents. The preflight uses the existing `pg` driver and the same TLS certificate validation as the app, with a bounded 10-second connection timeout and transaction-local statement timeout. It begins a read-only transaction, reads only the database name and public table names/count, and rolls back. It never prints the URL, password, raw connection error, or row data. It does not create or alter tables or import data. Do not share connection strings or passwords when reporting an error.

The migration commands above are **not run as part of preparing this project**. The `schema` command creates the PostgreSQL tables; it is not automatically run by `npm start`. Use the connection method and URL copied from the Supabase dashboard. Supabase recommends a direct connection for long-running backends and migrations; use its session pooler where a direct IPv6 endpoint is unreachable from an IPv4-only network. The migration requires a PostgreSQL connection that supports transactions. Review [Supabase's connection guidance](https://supabase.com/docs/guides/database/connecting-to-postgres) before choosing a URL.

If preflight reports `SELF_SIGNED_CERT_IN_CHAIN`, download the project's root certificate from **Supabase Dashboard → Database → Settings → SSL Configuration**. Save it outside the repository, then set `DATABASE_SSL_CA_FILE` in the ignored local `.env` to its local file path (for example, `C:/Users/User/Documents/secure/supabase-root.crt`). `scripts/postgres-connection.js` will use that CA while continuing to verify the TLS chain and hostname. Never work around certificate errors by disabling certificate verification.

### Repeatable import behavior

1. Create a fresh, verified SQLite backup and keep it outside Git.
2. Create/select an empty Supabase project or a clean schema. Do not target a database that contains unrelated app data.
3. Run the `schema` command above and inspect the schema in Supabase.
4. Run `import <backup.sqlite>`. It validates the SQLite schema, integrity, and foreign keys, then loads all 22 app tables in bounded multi-row inserts (up to 1,000 rows and 4 MiB of values per batch). Each batch commits independently; the import records progress in `pq_sqlite_import_state` and can be safely rerun with the same backup after an interruption. PostgreSQL `statement_timeout` is set to zero on the migration connection and locally in each batch transaction. Connection attempts remain bounded and retry up to three times. Password hashes, session hashes, and reset-code hashes are copied without transformation.
5. The first import refuses to proceed if any target app table already has rows. It preserves primary keys, applies upserts by primary key, and never deletes PostgreSQL-only rows. Existing constraints and triggers remain enabled: tables load in parent-before-child order, and opportunity self-links are restored after all opportunity rows exist. No trigger disabling or index removal is attempted. A different backup fingerprint or unexpected target counts stops the import for manual review. If SQLite rows have been removed since a prior import, compare will show a count difference; resolve it deliberately rather than deleting automatically.
6. Run `compare <backup.sqlite>`. Review per-table SQLite/PostgreSQL row counts and every listed foreign-key orphan count. Expected result before cutover: matching counts and zero orphans. Resolve any differences before proceeding.

The importer never prints row contents, user names/emails, password hashes, session tokens, reset-code hashes, or the connection URL. It reports only the backup path/digest, counts, table names, and relationship totals. Each committed batch is idempotent, so an interrupted run can replay completed batches without duplicate primary-key rows. A failed connection still prevents any transfer; batching and statement timeout settings cannot repair DNS, firewall, TLS, credentials, or network route failures. Do not share a connection error dump if it contains private host details.

### Current Supabase staging status (2026-11-14)

The prepared 19-table schema and a verified SQLite snapshot have been loaded into the dedicated `PQ Tutor Website` Supabase project. The snapshot SHA-256 and all 18 app-table counts match; the 12 checked foreign-key relationships have zero orphan rows. The imported data includes one approved admin and one approved learner. The app's PostgreSQL adapter has not yet completed a connection from the local Node environment, so sign-in/permission checks against PostgreSQL and app cutover remain outstanding. Keep `PQ_DATABASE_DRIVER=sqlite` until the Node preflight succeeds and the staging app journeys are verified. The verified SQLite backup remains outside this repository; never commit it.

### Application verification before cutover

The selectable PostgreSQL adapter is implemented, but the app has not connected to Supabase or been validated with imported app records. Before cutover, run it against a **staging copy** of the migrated database while production/local SQLite remains unchanged. Verify:

- Sign in using the existing admin account and a test learner account; confirm the existing scrypt hashes authenticate without resetting passwords.
- Admin-only learner approval, resource/schedule/update/opportunity management, quiz management, physical marks, and reports work only for admins.
- Pending learners cannot access protected resources, quizzes, marks, reports, or another account; approved learners see only their own account/results and grade-appropriate content.
- Public schedules/opportunities remain public; opportunity discovery/status expiry works; Firecrawl credentials remain server-only.
- Learner quiz result release timing, physical-mark privacy, anonymous feedback behavior, and email preview/test mode remain unchanged.
- Session expiry/logout and password reset still behave as expected. Decide whether to preserve current sessions from the snapshot or invalidate them at cutover; invalidating them requires learners/admins to sign in again but avoids keeping old sessions active longer than needed.

Use test accounts and no real email sends during staging. Check that uploaded resource storage is migrated separately if any files exist by then; SQLite rows do not contain the file bytes.

### Later cutover and rollback (not authorized or performed here)

At a later, separately approved change: pause registrations, admin edits, scheduled discovery, and other database writes; create a final verified SQLite backup; import that final snapshot; compare counts/relationships; complete staging sign-in/permission checks; then deploy the reviewed PostgreSQL adapter and set `DATABASE_URL` only in the server's secret environment. Keep `PQ_DATABASE_PATH`/SQLite unchanged and the final SQLite backup preserved through the observation period. Monitor authentication and database errors before reopening writes.

To roll back before PostgreSQL has accepted new writes, stop the app and set `PQ_DATABASE_DRIVER=sqlite` (or remove the variable), then start the SQLite-compatible version; it uses `data/pq-tutor.sqlite` or the configured `PQ_DATABASE_PATH`. If PostgreSQL has accepted new registrations, edits, quiz attempts, or other writes, switching straight back to the old SQLite file would lose those changes. Pause writes and export/reconcile the PostgreSQL-only changes back to SQLite (or obtain a specific data-loss decision) before rollback. Never delete either database during rollback.

### Current database inventory

Use `node scripts/sqlite-inventory.js <backup.sqlite>` to inspect table counts, column names, and foreign-key shape without printing any records. Inventory output reflects that backup snapshot only; take a fresh backup and compare fresh counts before any later import.

## Public opportunities directory and staff review state (schema versions 6–7)

The public Opportunities page separates listings published through PQ Tutor's review process from external websites learners can browse themselves. External directory links are stored in `opportunity_directory_links`, not `opportunity_sources`; they are never scraped, automatically checked, or treated as official applications. The directory carries forward the exact three links and descriptions shown in the admin's original “Manual discovery leads” block, which remains unchanged. Those same links are available to learners in the public “More places to search” section; they remain separate from scraper configuration and reviewed opportunity listings. Public APIs return enabled directory entries and published, non-expired reviewed opportunities; scraper settings remain admin-only.

SQLite remains the default and applies these additive migrations at startup, preserving existing rows. Version 6 seeds the same three discovery links that were already listed in the admin manual-discovery area. Version 7 adds `opportunities.reviewed_at`: public results now require both `status=published` and a staff review timestamp. Existing published manual, non-sample listings are treated as previously approved; automatic listings are not. Back up `data/pq-tutor.sqlite` before starting the updated app. Existing PostgreSQL or Turso databases require versions 6 and 7 before selecting that driver:

- PostgreSQL: apply `migrations/postgres/005-opportunity-directory.sql` after version 5 (`004-calendar.sql`), then `migrations/postgres/006-opportunity-review.sql`. These create the separate directory, seed only the existing manual discovery links, enable row-level security without browser policies, add the review timestamp, and record versions 6 and 7.
- Turso: from the project folder run `npm.cmd run migrate:turso:opportunity-directory` and then `npm.cmd run migrate:turso:opportunity-review`, with the Turso URL and token already set privately in `.env`. Both commands are safe to repeat and report only schema status and aggregate counts.

If the prepared SQLite import is run later, both import tools recognize only the exact built-in directory seed rows, clear those known migration seeds before transfer, and then copy the SQLite directory records. They stop if the target directory has been edited or contains custom links, so custom directory records are not silently replaced. Listings imported automatically by feeds or Firecrawl remain out of the learner feed until a tutor uses the admin Publish action; refreshing an unchanged source listing preserves its review date, while changed details require another review. Older automatically published records have no reliable staff-review history and stay hidden until an admin reviews and republishes them.

Neither remote migration is run by app startup. Do not run either migration unless you intentionally prepare that remote database; changing the app's active database still requires a separate decision.

## Private learner profiles (schema version 8)

Approved learners have a private **My profile** panel in their existing dashboard. Learners may update their display name and the parent/guardian name, relationship, phone, and optional email already associated with their account. The sign-in email is read-only here; grade and the saved grade-appropriate subject selection are displayed but cannot be changed by the learner. Changes to a guardian email address clear its previous email-consent flag so consent is not carried over to a different address. There is no self-service grade/subject request workflow; learners should contact their tutor for a change that needs staff approval.

Profile pictures accept PNG, JPEG, and WebP only, up to 5 MB, with file structure and image dimensions checked from the uploaded bytes. SVG and other formats are rejected. Files get generated UUID storage names and are saved outside the public static-file list under the configured database directory's `uploads` folder. The learner picture endpoint requires that learner's approved session; the tutor/admin endpoint requires staff access. Learner profile fields are returned only from the approved learner profile route and staff-only learner records.

SQLite adds `users.profile_picture_storage` with startup migration version 8 and preserves current rows. For PostgreSQL, apply `migrations/postgres/007-learner-profile.sql` after schema version 7. For Turso, run `npm.cmd run migrate:turso:learner-profile` from the project folder with the private Turso settings already configured. These remote migrations are explicit and do not run automatically.

For deployment, mount a persistent, private, writable disk at the app's data directory (or the directory containing `PQ_DATABASE_PATH`) so pictures survive restarts and redeploys. Keep that directory outside public static hosting and include its `uploads` folder in backups. If account rows are imported to another driver, copy the matching files from the SQLite `data/uploads` folder to the target app's persistent `uploads` folder while preserving their generated filenames; the database import scripts copy the filename reference, not the binary files.

## Learner profile access and account details (schema version 9)

The learner identity (avatar and name) in the dashboard sidebar opens the private profile page. No additional sidebar tab is added. The profile displays the tutor-approved grade and subjects as read-only facts, while a learner can update their display name, optional unique username, own phone number, and the existing parent/guardian contacts. Usernames are case-insensitive and optional; existing accounts keep their email sign-in until they choose a username. Email addresses are not edited as ordinary profile fields: a learner must enter their current password, receive a one-time code at the new address, and confirm it before the login address changes. Codes expire after 10 minutes and are limited to five attempts. Email changes are unavailable unless Resend is configured, or local loopback preview mode is enabled; preview mode sends no mail and displays a test code in the signed-in session. Never use preview mode in production.

SQLite applies version 9 additively at app startup. Before selecting a remote database, apply its matching schema change explicitly. PostgreSQL: apply `migrations/postgres/008-learner-account-details.sql` after version 8. Turso: run `npm.cmd run migrate:turso:learner-account` after versions 1–8 are already prepared. Neither remote migration is run automatically. The staging import tools copy the new account fields; Turso intentionally invalidates pending email-verification codes during import.

## Tutor registration and staff roles (schema version 10)

The sign-in page uses one account-type selector for learners and Tutor/Admin staff. Registration offers learner or tutor accounts; it never creates an admin account. All registrations start pending and require main-admin approval. Learner registration keeps the existing grade, subject, enrollment and guardian fields. Tutor registration collects a phone number, subjects they can tutor, and an optional education/tutoring background. Pending accounts cannot sign in. The main admin approves learner and tutor requests from Learner approvals.

The app uses `account_type` to distinguish learners, tutors and the main admin while retaining the legacy database `role` values for compatibility. Tutors share the staff dashboard and its server-authorized learner, resource, schedule, calendar, update, quiz, marks and report tools. The Opportunities and Parent feedback tabs and APIs remain main-admin-only. Only the main admin can approve new learner or tutor registrations.

SQLite applies version 10 additively at startup. For PostgreSQL, apply `migrations/postgres/010-tutor-accounts.sql` after version 9. For Turso, run `npm.cmd run migrate:turso:tutor-accounts` after versions 1–9 are already prepared. These remote migrations are explicit and are not run automatically. The import tools include the new `account_type` and tutor registration fields. Back up the SQLite database before starting the updated app.

The profile page displays a loading state while account details are fetched and a clear error state if they cannot be loaded. Account fields and email verification codes remain server-side and private to the learner and authorized staff.

## Resource folders (schema version 12)

Staff can create and rename folders within a grade and subject, upload resources directly into a folder, and delete folders only when they are empty. Learners see the same grade/subject/folder structure, but only folders that contain published resources for their approved grade. Existing resources are preserved and assigned to folders named from their current topic; each resource keeps its existing topic and file. Uploaded files continue to use the private `data/uploads` storage and the existing authenticated download routes.

SQLite creates the additive `resource_folders` table and `resources.folder_id` column at startup, then backfills folder assignments from each resource's existing topic. PostgreSQL: apply `migrations/postgres/011-resource-folders.sql` after the existing migrations. Turso/libSQL: apply `migrations/turso/010-resource-folders.sql` after the existing migrations. Remote database migrations are explicit and are not run at app startup. Do not change the active database as part of applying a migration.

The SQLite-to-PostgreSQL and SQLite-to-Turso import manifests now include resource folders and the resource folder reference. If importing a snapshot after this update, first prepare the target schema with the version 12 migration and use the updated importer. No resource records or files are deleted by this schema change.
