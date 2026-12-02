import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import initSqlJs from 'sql.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'bulletin-local-dev-secret-change-me';
const dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'neighborly.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const SQL = await initSqlJs({ locateFile: (file) => path.join(__dirname, 'node_modules', 'sql.js', 'dist', file) });
const rawDb = fs.existsSync(dbPath) ? new SQL.Database(fs.readFileSync(dbPath)) : new SQL.Database();
rawDb.run('PRAGMA foreign_keys = ON');
function persistDb() { fs.writeFileSync(dbPath, Buffer.from(rawDb.export())); }
const db = {
  exec(sql) { const result = rawDb.exec(sql); persistDb(); return result; },
  prepare(sql) {
    return {
      get(...params) { const stmt = rawDb.prepare(sql); stmt.bind(params); const row = stmt.step() ? stmt.getAsObject() : undefined; stmt.free(); return row; },
      all(...params) { const stmt = rawDb.prepare(sql); stmt.bind(params); const rows = []; while (stmt.step()) rows.push(stmt.getAsObject()); stmt.free(); return rows; },
      run(...params) { const stmt = rawDb.prepare(sql); stmt.bind(params); stmt.step(); stmt.free(); const id = rawDb.exec('SELECT last_insert_rowid() AS id')[0]?.values?.[0]?.[0] ?? 0; persistDb(); return { lastInsertRowid: id }; }
    };
  },
  transaction(fn) { return (...args) => { const result = fn(...args); persistDb(); return result; }; }
};
const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
rawDb.exec(schema);
persistDb();

function removeDemoContent() {
  const demoEmails = ['marisol@example.com', 'jordan@example.com'];
  const demoTitles = ['A ride to my physical therapy appointment', 'Help setting up my new tablet', 'Grocery pickup from Safeway'];
  db.prepare(`DELETE FROM matches WHERE request_id IN (SELECT id FROM help_requests WHERE title IN (?, ?, ?)) OR volunteer_id IN (SELECT id FROM users WHERE email IN (?, ?))`).run(...demoTitles, ...demoEmails);
  db.prepare(`DELETE FROM help_requests WHERE title IN (?, ?, ?) OR requester_id IN (SELECT id FROM users WHERE email IN (?, ?))`).run(...demoTitles, ...demoEmails);
  db.prepare(`DELETE FROM audit_log WHERE action = 'seeded_demo' OR actor_id IN (SELECT id FROM users WHERE email IN (?, ?))`).run(...demoEmails);
  db.prepare('DELETE FROM users WHERE email IN (?, ?)').run(...demoEmails);
  db.prepare(`UPDATE users SET name = 'Admin' WHERE email = 'admin@neighborly95120.org' AND role = 'admin'`).run();
}
function ensureSystemAdmin() {
  const admin = db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('admin');
  if (admin) return;
  const email = process.env.ADMIN_EMAIL || 'admin@neighborly95120.org';
  const password = process.env.ADMIN_PASSWORD || 'neighborly-demo';
  db.prepare(`INSERT INTO users (name, email, password_hash, role, zip_code, status) VALUES ('Admin', ?, ?, 'admin', '95120', 'active')`).run(email, bcrypt.hashSync(password, 12));
}
removeDemoContent();
ensureSystemAdmin();
function ensureBoardExample() {
  const admin = db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('admin');
  if (!admin) return;
  const title = 'Example: Help carrying two boxes';
  const existing = db.prepare('SELECT id FROM help_requests WHERE title = ?').get(title);
  if (existing) return;
  db.prepare(`INSERT INTO help_requests (requester_id, title, description, category, urgency, location, preferred_time, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(admin.id, title, 'A small starter post from the BulletinUs team so neighbors can see how the board works. Admin can complete or remove it later.', 'home', 'flexible', 'Almaden Valley', 'Weekend afternoon', 'open');
}
ensureBoardExample();

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(path.join(__dirname, 'public')));

const safeUser = (user) => user && ({ id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role, zip_code: user.zip_code, status: user.status });
function issueToken(user) { return jwt.sign({ id: user.id, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: '7d' }); }
function auth(req, res, next) {
  const token = req.cookies.neighborly_session;
  if (!token) return res.status(401).json({ error: 'Please sign in to continue.' });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); } catch { return res.status(401).json({ error: 'Your session has expired. Please sign in again.' }); }
}
function adminOnly(req, res, next) { if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin access required.' }); next(); }
function log(actorId, action, details = '') { db.prepare('INSERT INTO audit_log (actor_id, action, details) VALUES (?, ?, ?)').run(actorId || null, action, details); }

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'bulletinus', time: new Date().toISOString() }));

app.post('/api/auth/register', (req, res) => {
  const { name, email, phone, password, role = 'senior', zip_code = '95120', referral_code } = req.body || {};
  if (!name?.trim() || !email?.trim() || !password || password.length < 8) return res.status(400).json({ error: 'Please provide a name, valid email, and password with at least 8 characters.' });
  if (!['senior', 'volunteer'].includes(role)) return res.status(400).json({ error: 'Choose a senior or volunteer account.' });
  try {
    const result = db.prepare('INSERT INTO users (name, email, phone, password_hash, role, zip_code) VALUES (?, ?, ?, ?, ?, ?)').run(name.trim(), email.trim().toLowerCase(), phone?.trim() || null, bcrypt.hashSync(password, 12), role, zip_code || '95120');
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
    log(user.id, 'account_created', `${role} account`);
    if (referral_code?.trim()) {
      const referral = db.prepare('SELECT user_id FROM referral_codes WHERE code = ?').get(referral_code.trim().toUpperCase());
      if (referral && referral.user_id !== user.id) {
        db.prepare('INSERT OR IGNORE INTO referrals (referrer_id, referred_id) VALUES (?, ?)').run(referral.user_id, user.id);
        db.prepare('INSERT INTO rewards (user_id, points, reason) VALUES (?, ?, ?)').run(referral.user_id, 25, 'A neighbor joined with your referral');
        db.prepare('INSERT INTO rewards (user_id, points, reason) VALUES (?, ?, ?)').run(user.id, 10, 'Joined through a neighbor referral');
        log(referral.user_id, 'referral_completed', `New neighbor #${user.id}`);
      }
    }
    res.cookie('neighborly_session', issueToken(user), { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 7 * 24 * 3600 * 1000 });
    res.status(201).json({ user: safeUser(user) });
  } catch (error) { res.status(error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 500).json({ error: error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'An account with that email already exists.' : 'Could not create your account.' }); }
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email?.trim().toLowerCase());
  if (!user || !bcrypt.compareSync(password || '', user.password_hash) || user.status === 'suspended') return res.status(401).json({ error: 'Email or password is not correct.' });
  res.cookie('neighborly_session', issueToken(user), { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 7 * 24 * 3600 * 1000 });
  log(user.id, 'signed_in');
  res.json({ user: safeUser(user) });
});

app.post('/api/auth/logout', (req, res) => { res.clearCookie('neighborly_session'); res.json({ ok: true }); });
app.get('/api/auth/me', auth, (req, res) => res.json({ user: safeUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)) }));

app.patch('/api/profile', auth, (req, res) => {
  const { name, phone, zip_code } = req.body || {};
  if (!name?.trim() || !zip_code?.trim()) return res.status(400).json({ error: 'Please include your name and ZIP code.' });
  db.prepare('UPDATE users SET name = ?, phone = ?, zip_code = ? WHERE id = ?').run(name.trim(), phone?.trim() || null, zip_code.trim(), req.user.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  log(req.user.id, 'profile_updated');
  res.json({ user: safeUser(user) });
});

const requestSelect = `SELECT r.*, u.name as requester_name, u.phone as requester_phone, v.name as volunteer_name FROM help_requests r LEFT JOIN users u ON u.id = r.requester_id LEFT JOIN users v ON v.id = r.assigned_volunteer_id`;
app.get('/api/requests', (req, res) => {
  const { category, urgency, neighborhood, status = 'open' } = req.query;
  const clauses = ['r.status = ?']; const params = [status];
  if (category && category !== 'all') { clauses.push('r.category = ?'); params.push(category); }
  if (urgency && urgency !== 'all') { clauses.push('r.urgency = ?'); params.push(urgency); }
  if (neighborhood && neighborhood !== 'all') { clauses.push('r.location LIKE ?'); params.push(`%${neighborhood}%`); }
  const requests = db.prepare(`${requestSelect} WHERE ${clauses.join(' AND ')} ORDER BY CASE r.urgency WHEN 'today' THEN 1 WHEN 'soon' THEN 2 ELSE 3 END, r.created_at DESC LIMIT 50`).all(...params);
  res.json({ requests });
});

app.post('/api/requests', auth, (req, res) => {
  const { title, description, category, urgency = 'flexible', location = 'San José', preferred_time } = req.body || {};
  if (!title?.trim() || !description?.trim() || !['rides', 'groceries', 'technology', 'home', 'companionship', 'other'].includes(category)) return res.status(400).json({ error: 'Please complete the request title, details, and category.' });
  const result = db.prepare(`INSERT INTO help_requests (requester_id, title, description, category, urgency, location, preferred_time) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(req.user.id, title.trim(), description.trim(), category, urgency, location?.trim() || 'San José', preferred_time?.trim() || null);
  log(req.user.id, 'request_created', title.trim());
  res.status(201).json({ request: db.prepare(`${requestSelect} WHERE r.id = ?`).get(result.lastInsertRowid) });
});

app.post('/api/requests/:id/claim', auth, (req, res) => {
  if (req.user.role !== 'volunteer') return res.status(403).json({ error: 'Only volunteer accounts can offer help.' });
  const request = db.prepare('SELECT * FROM help_requests WHERE id = ? AND status = ?').get(req.params.id, 'open');
  if (!request) return res.status(404).json({ error: 'This request is no longer available.' });
  db.prepare('UPDATE help_requests SET assigned_volunteer_id = ?, status = ? WHERE id = ?').run(req.user.id, 'matched', req.params.id);
  db.prepare('INSERT INTO matches (request_id, volunteer_id, status) VALUES (?, ?, ?)').run(req.params.id, req.user.id, 'accepted');
  log(req.user.id, 'request_claimed', `Request #${req.params.id}`);
  res.json({ ok: true });
});

app.get('/api/dashboard', auth, (req, res) => {
  const stats = req.user.role === 'volunteer' ? {
    available: db.prepare("SELECT COUNT(*) as count FROM help_requests WHERE status = 'open'").get().count,
    helped: db.prepare("SELECT COUNT(*) as count FROM help_requests WHERE assigned_volunteer_id = ? AND status IN ('matched','completed')").get(req.user.id).count,
    hours: db.prepare("SELECT COUNT(*) as count FROM help_requests WHERE assigned_volunteer_id = ? AND status IN ('matched','completed')").get(req.user.id).count * 1.5
  } : {
    posted: db.prepare('SELECT COUNT(*) as count FROM help_requests WHERE requester_id = ?').get(req.user.id).count,
    active: db.prepare("SELECT COUNT(*) as count FROM help_requests WHERE requester_id = ? AND status IN ('open','matched')").get(req.user.id).count,
    matches: db.prepare("SELECT COUNT(*) as count FROM help_requests WHERE requester_id = ? AND status = 'matched'").get(req.user.id).count
  };
  const requests = db.prepare(`${requestSelect} WHERE ${req.user.role === 'volunteer' ? "r.status = 'open'" : 'r.requester_id = ?'} ORDER BY r.created_at DESC LIMIT 6`).all(...(req.user.role === 'volunteer' ? [] : [req.user.id]));
  res.json({ stats, requests });
});

app.get('/api/contacts', auth, (req, res) => {
  const contacts = db.prepare(`SELECT id, name, role, zip_code FROM users WHERE id != ? AND status = 'active' ORDER BY CASE role WHEN 'admin' THEN 1 WHEN 'volunteer' THEN 2 ELSE 3 END, name LIMIT 100`).all(req.user.id);
  res.json({ contacts });
});

app.get('/api/messages/:userId', auth, (req, res) => {
  const other = db.prepare(`SELECT id, name, role FROM users WHERE id = ? AND status = 'active'`).get(req.params.userId);
  if (!other) return res.status(404).json({ error: 'That neighbor is not available.' });
  const messages = db.prepare(`SELECT m.id, m.sender_id, m.recipient_id, m.body, m.created_at, u.name as sender_name FROM messages m JOIN users u ON u.id = m.sender_id WHERE (m.sender_id = ? AND m.recipient_id = ?) OR (m.sender_id = ? AND m.recipient_id = ?) ORDER BY m.created_at ASC LIMIT 200`).all(req.user.id, other.id, other.id, req.user.id);
  db.prepare('UPDATE messages SET read_at = CURRENT_TIMESTAMP WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL').run(other.id, req.user.id);
  res.json({ other, messages });
});

app.post('/api/messages', auth, (req, res) => {
  const recipientId = Number(req.body?.recipient_id);
  const body = req.body?.body?.trim();
  const recipient = db.prepare(`SELECT id, name, role FROM users WHERE id = ? AND status = 'active'`).get(recipientId);
  if (!recipient || !body || body.length > 1000 || recipient.id === req.user.id) return res.status(400).json({ error: 'Choose an available neighbor and write a message under 1,000 characters.' });
  const result = db.prepare('INSERT INTO messages (sender_id, recipient_id, body) VALUES (?, ?, ?)').run(req.user.id, recipient.id, body);
  log(req.user.id, 'message_sent', `Message to user #${recipient.id}`);
  res.status(201).json({ message: db.prepare(`SELECT m.id, m.sender_id, m.recipient_id, m.body, m.created_at, u.name as sender_name FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`).get(result.lastInsertRowid) });
});

app.get('/api/reviews', auth, (_req, res) => {
  const reviews = db.prepare('SELECT r.id, r.rating, r.body, r.created_at, u.name as reviewer_name FROM reviews r JOIN users u ON u.id = r.reviewer_id WHERE u.status = "active" ORDER BY r.created_at DESC LIMIT 24').all();
  res.json({ reviews });
});

app.post('/api/reviews', auth, (req, res) => {
  const rating = Number(req.body?.rating);
  const body = req.body?.body?.trim();
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !body || body.length > 500) return res.status(400).json({ error: 'Choose a 1–5 star rating and write a review under 500 characters.' });
  const result = db.prepare('INSERT INTO reviews (reviewer_id, rating, body) VALUES (?, ?, ?)').run(req.user.id, rating, body);
  db.prepare('INSERT INTO rewards (user_id, points, reason) VALUES (?, ?, ?)').run(req.user.id, 5, 'Shared a community review');
  log(req.user.id, 'review_posted');
  res.status(201).json({ review: db.prepare('SELECT r.id, r.rating, r.body, r.created_at, u.name as reviewer_name FROM reviews r JOIN users u ON u.id = r.reviewer_id WHERE r.id = ?').get(result.lastInsertRowid) });
});

app.get('/api/referrals', auth, (req, res) => {
  const existing = db.prepare('SELECT code FROM referral_codes WHERE user_id = ?').get(req.user.id);
  const code = existing?.code || `BULLETINUS-${req.user.id}-${String(req.user.name).replace(/[^a-z0-9]/gi, '').slice(0, 8).toUpperCase()}`;
  db.prepare('INSERT OR IGNORE INTO referral_codes (user_id, code) VALUES (?, ?)').run(req.user.id, code);
  const points = db.prepare('SELECT COALESCE(SUM(points), 0) as points FROM rewards WHERE user_id = ?').get(req.user.id).points;
  const referrals = db.prepare('SELECT r.id, r.created_at, u.name as referred_name FROM referrals r JOIN users u ON u.id = r.referred_id WHERE r.referrer_id = ? ORDER BY r.created_at DESC').all(req.user.id);
  const perks = points >= 100 ? ['Community champion', 'Priority volunteer opportunities', 'BulletinUs sticker pack'] : points >= 25 ? ['Neighbor helper', 'Early access to new opportunities'] : ['New neighbor welcome badge'];
  res.json({ code, points, referrals, perks });
});

app.get('/api/admin/overview', auth, adminOnly, (_req, res) => {
  const overview = {
    users: db.prepare('SELECT COUNT(*) as count FROM users WHERE role != "admin"').get().count,
    volunteers: db.prepare('SELECT COUNT(*) as count FROM users WHERE role = "volunteer" AND status = "active"').get().count,
    openRequests: db.prepare('SELECT COUNT(*) as count FROM help_requests WHERE status = "open"').get().count,
    completed: db.prepare('SELECT COUNT(*) as count FROM help_requests WHERE status = "completed"').get().count,
    recentRequests: db.prepare(`${requestSelect} ORDER BY r.created_at DESC LIMIT 8`).all(),
    recentUsers: db.prepare('SELECT id, name, email, role, status, zip_code, created_at FROM users ORDER BY created_at DESC LIMIT 8').all(),
    activity: db.prepare('SELECT a.*, u.name as actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.created_at DESC LIMIT 8').all()
  };
  res.json(overview);
});

app.patch('/api/admin/users/:id/status', auth, adminOnly, (req, res) => {
  if (!['active', 'suspended'].includes(req.body?.status)) return res.status(400).json({ error: 'Invalid status.' });
  db.prepare('UPDATE users SET status = ? WHERE id = ? AND role != "admin"').run(req.body.status, req.params.id);
  log(req.user.id, 'user_status_changed', `User #${req.params.id}: ${req.body.status}`);
  res.json({ ok: true });
});

app.patch('/api/admin/requests/:id/status', auth, adminOnly, (req, res) => {
  if (!['open', 'matched', 'completed', 'cancelled'].includes(req.body?.status)) return res.status(400).json({ error: 'Invalid status.' });
  db.prepare('UPDATE help_requests SET status = ? WHERE id = ?').run(req.body.status, req.params.id);
  log(req.user.id, 'request_status_changed', `Request #${req.params.id}: ${req.body.status}`);
  res.json({ ok: true });
});

app.use((_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

if (process.argv.includes('--init-db')) { console.log(`Database ready at ${dbPath}`); process.exit(0); }
app.listen(PORT, () => console.log(`BulletinUs is running at http://localhost:${PORT}`));
