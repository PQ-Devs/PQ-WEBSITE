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

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PQ_HOST` | `127.0.0.1` | Interface the local server binds to. |
| `PQ_PORT` / `PORT` | `3000` | HTTP port. `PQ_PORT` takes precedence; hosted services can use their standard `PORT` variable. |
| `PQ_DATABASE_PATH` | `data/pq-tutor.sqlite` | SQLite database file. Keep this file private and out of source control. |
| `PQ_DATABASE_DRIVER` | `sqlite` | Select `sqlite` (default) or `postgres`. PostgreSQL also requires `DATABASE_URL` and a prepared/imported schema. |
| `DATABASE_URL` | unset | PostgreSQL connection URL read only by the server process. Keep the real URL in a private environment setting; do not commit it or expose it to browser code. |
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

All bundled schedules, resources, notices, and quizzes are examples. There are no seeded learner accounts or real learner marks.

## SQLite to Supabase PostgreSQL migration preparation

**SQLite remains the default and active database.** `PQ_DATABASE_DRIVER` defaults to `sqlite`, and `server.js` opens Node's built-in `node:sqlite` database at `data/pq-tutor.sqlite` (or `PQ_DATABASE_PATH` if explicitly set). Setting `PQ_DATABASE_DRIVER=postgres` selects the new server-only PostgreSQL adapter, which reads `DATABASE_URL`. The adapter refuses to create or migrate a PostgreSQL schema; the prepared schema and data must exist first. Do not set the driver to `postgres` until a separate staging check and cutover are approved.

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

### Repeatable import behavior

1. Create a fresh, verified SQLite backup and keep it outside Git.
2. Create/select an empty Supabase project or a clean schema. Do not target a database that contains unrelated app data.
3. Run the `schema` command above and inspect the schema in Supabase.
4. Run `import <backup.sqlite>`. It validates the SQLite schema, integrity, and foreign keys, then imports all 18 app tables in one PostgreSQL transaction while preserving primary keys. Unique conflicts or failed constraints roll back the whole import. Password hashes, session hashes, and reset-code hashes are copied without transformation.
5. The first import refuses to proceed if any target app table already has rows. A successful import records only its source SHA-256 and table counts in `pq_sqlite_import_state`. Re-running uses upserts on each table's primary key, so it does not create duplicate primary-key rows. It does not delete PostgreSQL-only rows. If SQLite rows have been removed since a prior import, compare will show a count difference; resolve it deliberately rather than deleting automatically.
6. Run `compare <backup.sqlite>`. Review per-table SQLite/PostgreSQL row counts and every listed foreign-key orphan count. Expected result before cutover: matching counts and zero orphans. Resolve any differences before proceeding.

The importer never prints row contents, user names/emails, password hashes, session tokens, reset-code hashes, or the connection URL. It reports only the backup path/digest, counts, table names, and relationship totals. Do not share a connection error dump if it contains private host details.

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
