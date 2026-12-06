# PQ Tutor

I started PQ Tutor as a personal project for my tutor: a website that makes his tutoring service easier for learners and families to understand and use. I shaped the features around the needs of the service, from tutoring and study materials to schedules and opportunities.

The platform supports South African secondary-school learners following CAPS: Mathematics for Grades 8–12 and Physical Sciences for Grades 10–12. It brings the public information site together with separate spaces for learners, tutors, and the main administrator.

## What the app includes

### Public pages

- Home, About, weekly schedule, public updates, opportunities, and parent/caregiver feedback.
- A public opportunities feed for tutor-reviewed listings, kept separate from external discovery links and configured discovery sources.
- Responsive layouts for desktop and mobile.

### Learner space

- Account registration with tutor/admin approval before access to learner features.
- A grade-aware resource library with subject folders and downloadable materials.
- Updates for everyone plus private grade/subject updates.
- Calendar with relevant shared activities, attendance schedule entries, and learner-owned study reminders.
- Quizzes, released results, and profile details.

### Tutor and administrator spaces

- Tutor workspace for learner support, resource and folder management, schedules, shared calendar events, updates, quizzes, and learner marks/reports.
- Main-admin controls for learner and tutor account approvals, approved-account directories, opportunities, and parent feedback.
- Server-side role and audience checks protect learner and staff API routes.

## Technology

- Node.js server with a browser-based HTML, CSS, and JavaScript front end.
- SQLite is the default database. The project also includes server-side Turso/libSQL and PostgreSQL adapters and migration tools; remote databases must be prepared explicitly before the app uses them.
- Passwords are hashed with Node.js `scrypt`; session tokens are stored as hashes.
- Optional Firecrawl integration supports administrator-configured opportunity discovery. It runs on the server and is disabled unless configured.

## Run locally

Use Node.js 24 or newer. In PowerShell, from the repository directory:

```powershell
npm install
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Edit `.env` only if you need non-default settings. The default driver is SQLite, stored under `data/`, which is ignored by Git. Start the app:

```powershell
npm.cmd start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000).

There are no default login credentials. Create the first administrator locally with:

```powershell
npm.cmd run create-admin
```

The setup asks for a name, email, and password. Keep credentials private. Learner registrations remain pending until approved by an authorized staff member.

## Database configuration and migrations

SQLite is the local default. Select a remote driver only when its credentials and prepared schema are available:

- `PQ_DATABASE_DRIVER=sqlite` (default), using `PQ_DATABASE_PATH` or `data/pq-tutor.sqlite`.
- `PQ_DATABASE_DRIVER=turso`, using server-only `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
- `PQ_DATABASE_DRIVER=postgres`, using server-only `DATABASE_URL`.

Remote database schemas are **not** migrated automatically at app startup. Use the read-only preflight before a Turso session:

```powershell
npm.cmd run preflight:turso
```

Apply only the documented, versioned migrations required by the target database. Turso migration commands are listed in `package.json` and use the ignored `.env` file. The resource-folder migration is also repeatable and preserves existing resource rows. PostgreSQL schema and migration SQL lives under `migrations/postgres/`; Turso SQL migrations live under `migrations/turso/`.

Do not run schema-import commands as a substitute for migrations. Importing database records is a separate, explicit operation. Back up the intended database before changes and never commit database files or credentials.

See [CONFIGURATION.md](CONFIGURATION.md) for database, email, opportunity-discovery, upload-storage, and deployment details.

## Email and scheduled work

Email previews do not send messages. Calendar reminder delivery is disabled by default and has a dry-run command. Real reminder delivery requires production configuration and a scheduler on the hosting provider. Opportunity discovery can run through its configured scheduler or the `discover:opportunities` command. API keys and mail credentials belong only in private server environment settings, never in browser code or Git.

## Project layout

```text
app.js, assessments.js, calendar.js   Browser interactions and dashboard modules
calendar.css                          Calendar-specific styles
index.html                            Public pages and dashboard shell
styles.css                            Shared and general page styles
schedule-page.css                     Schedule page styles
opportunities-page.css                Opportunities page styles
server.js                             HTTP server, routes, validation, and authorization
lib/                                  Database adapters and workers
migrations/                           Versioned SQLite/Turso/PostgreSQL schema changes
scripts/                              Database checks, migrations, and maintenance tools
deploy/                               Example environment and scheduler configuration
tests/                                Integration checks for access and feature rules
*.png                                 App illustrations and founder portrait assets
```

## Working safely with the repository

- Never commit `.env`, database files, uploaded learner materials, or local backups.
- Use `.env.example` as the configuration template; it contains placeholders only.
- Keep learner, parent/guardian, and staff data private. Do not use real student data in screenshots or public demonstrations.
- Do not commit or publish changes containing credentials, private account records, or personal data.
