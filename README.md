# BulletinUs.org

A production-minded full-stack local support network for San José neighborhoods. BulletinUs connects seniors who need help with trusted volunteers and gives administrators a clear operations view.

## Run locally

```bash
npm install
npm run dev
```

Open http://localhost:3000.

The SQLite database is created automatically at `data/neighborly.db` using `schema.sql`. The app removes the original seeded demo seniors, volunteers, and requests on startup while preserving real accounts.

- Admin: `admin@neighborly95120.org` / `neighborly-demo`
- New accounts: create them from the site as a senior or volunteer.

After signing in as admin, use `/ ?admin=1` (without the space) or the admin view can be wired to a dedicated production route. For production, set `JWT_SECRET`, `DB_PATH`, and `NODE_ENV=production`, put the app behind HTTPS, and move the database to a managed Postgres service if deploying across multiple instances.

## Included

- Responsive, senior-friendly marketing and request-browsing experience
- Account creation for seniors and volunteers
- Secure httpOnly cookie sessions with bcrypt password hashing
- SQL schema with users, requests, matches, and audit logs
- Request creation, filtering, and volunteer claiming
- Role-aware dashboards with possible jobs, matching, and skip controls
- Private neighbor-to-neighbor messaging with admin, senior, and volunteer contacts
- Admin overview for request status and community activity
- Helmet hardening, rate limiting, foreign-key constraints, and indexed SQL queries
