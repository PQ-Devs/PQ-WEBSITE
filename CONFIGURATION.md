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
| `PQ_PORT` | `3000` | HTTP port. |
| `PQ_DATABASE_PATH` | `outputs/data/pq-tutor.sqlite` | SQLite database file. Keep this file private and out of source control. |
| `PQ_COOKIE_SECURE` | unset | Set to `1` only when HTTPS is configured in front of the app, so session cookies require HTTPS. |
| `PQ_EMAIL_PROVIDER` | `disabled` | Set to `preview` for local-only test codes, or `resend` to enable real code delivery. |
| `PQ_RESEND_API_KEY` | unset | Resend API key; required only with `PQ_EMAIL_PROVIDER=resend`. Keep it in the server environment, never in browser code or source control. |
| `PQ_EMAIL_FROM` | unset | Verified sender, e.g. `PQ Tutor <accounts@example.org>`; required only with Resend. |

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
- Public schedule entries, published updates, and opportunity listings are loaded from the local database. Staff-only endpoints provide create, edit, and remove controls. Use sample flags for illustrative schedules, notices, and listings.
- Opportunities marked as samples are automatically labeled as examples. For a non-sample listing, staff must provide ISO-format opening, deadline, and last-checked dates plus an HTTPS official link. Confirm dates and eligibility with the official provider before publishing.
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
