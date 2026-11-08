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
| `PQ_DATABASE_PATH` | `outputs/data/pq-tutor.sqlite` | SQLite database file. Keep this file private and out of source control. |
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
- Admins configure authorized RSS, Atom, public JSON feeds/API URLs, official webpages with JSON-LD, and Firecrawl domains from Admin → Opportunities. A Firecrawl source must be an official provider's HTTPS domain root and remain marked as a direct provider; these admin-managed source rows form the search allowlist. Firecrawl Search receives only the configured domain via `includeDomains`; the server rechecks each result hostname, resolves the public URL, checks its path against `robots.txt`, and only then asks Firecrawl to extract structured fields from that candidate page. Source pages outside the configured domain and application links outside all enabled, allowlisted official domains (including third-party listing sites) are rejected or omitted for review. Firecrawl listings are always created as `pending_review`; no Firecrawl result is published automatically. Missing fields stay blank and get an explicit review reason. Missing dates are never inferred and display as “Deadline not listed.” Staff must confirm terms and automated-access permission for every source. RSS/Atom/JSON/JSON-LD import behavior remains unchanged.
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
