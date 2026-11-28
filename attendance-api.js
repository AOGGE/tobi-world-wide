'use strict';
// Attendance Marks API: POST /api/attendance { action, ... }. Uses its own attendance_* tables.
const crypto = require('crypto');

const MAX_ACCURACY = 150; // metres: weaker GPS fixes are rejected
const MAX_ALLOWANCE = 50; // metres: extra tolerance for indoor GPS drift

const SCHEMA = `
CREATE TABLE IF NOT EXISTS attendance_sessions (
  id text PRIMARY KEY, institution text, faculty text, department text, level text,
  class_name text NOT NULL, course text NOT NULL, venue text NOT NULL,
  lat double precision NOT NULL, lng double precision NOT NULL, radius integer NOT NULL, late_after integer NOT NULL,
  code text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true,
  started_at timestamptz NOT NULL DEFAULT now(), ends_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS attendance_records (
  id bigserial PRIMARY KEY, session_id text NOT NULL REFERENCES attendance_sessions(id),
  name text NOT NULL, matric text NOT NULL, status text NOT NULL, distance integer, accuracy integer,
  device text, method text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, matric), UNIQUE (session_id, device));
CREATE TABLE IF NOT EXISTS attendance_roster (
  id bigserial PRIMARY KEY, class_name text NOT NULL, name text NOT NULL, matric text NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS attendance_roster_unique ON attendance_roster (lower(class_name), matric);
CREATE TABLE IF NOT EXISTS attendance_tokens (token_hash text PRIMARY KEY, role text NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS attendance_settings (key text PRIMARY KEY, value text NOT NULL);
CREATE TABLE IF NOT EXISTS attendance_failures (key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
`;

class Refusal extends Error {
  constructor(message, extra) { super(message); this.extra = extra; }
}

module.exports = function makeAttendance({ dbRows, withTransaction, sendJson, parseBody, tokenHash, hashPassword, verifyPassword }) {
  let ready;
  function ensureSchema() {
    if (!ready) {
      ready = withTransaction(async q => {
        await q('SELECT pg_advisory_xact_lock(724011)');
        for (const statement of SCHEMA.split(';').filter(x => x.trim())) await q(statement);
      }).catch(error => { ready = undefined; throw error; });
    }
    return ready;
  }

  const clean = (value, max = 100) => String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
  const matricOf = value => clean(value, 30).toUpperCase().replace(/\s+/g, '');
  const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  function distance(a, b, c, d) {
    const p = Math.PI / 180;
    const h = Math.sin((c - a) * p / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin((d - b) * p / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(h));
  }

  async function tooMany(key, limit) {
    const rows = await dbRows("SELECT count(*) AS n FROM attendance_failures WHERE key = ? AND created_at > now() - interval '15 minutes'", [key]);
    return Number(rows[0].n) >= limit;
  }
  async function recordFailure(key) {
    await dbRows("DELETE FROM attendance_failures WHERE created_at < now() - interval '1 day'");
    await dbRows('INSERT INTO attendance_failures (key) VALUES (?)', [key]);
  }

  async function sessionById(id) {
    const rows = await dbRows('SELECT *, (active AND ends_at > now()) AS is_open, EXTRACT(EPOCH FROM (now() - started_at)) / 60 AS minutes FROM attendance_sessions WHERE id = ?', [clean(id, 60)]);
    return rows[0];
  }

  // ---------- student actions (never return coordinates, codes or other students) ----------
  async function sessions() {
    return { sessions: await dbRows(`SELECT id, class_name AS "className", course, venue, ends_at AS "endsAt", (code <> '') AS "needsCode"
      FROM attendance_sessions WHERE active AND ends_at > now() ORDER BY started_at DESC`) };
  }

  async function checkin(b) {
    const name = clean(b.name, 80), matric = matricOf(b.matric), device = clean(b.device, 60);
    const { lat, lng, accuracy } = b;
    if (!name || !matric || !device) throw new Refusal('Enter your full name and matric number.');
    if (![lat, lng, accuracy].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || accuracy < 0) throw new Refusal('Location was not received.');
    const s = await sessionById(b.sessionId);
    if (!s || !s.is_open) throw new Refusal('This attendance session is closed.');
    if (s.code) {
      const key = `code:${s.id}:${device}`;
      if (await tooMany(key, 6)) throw new Refusal('Too many wrong codes. See your class rep.');
      if (String(b.code || '').trim() !== s.code) { await recordFailure(key); throw new Refusal('Wrong class code. Ask your class rep.'); }
    }
    const roster = await dbRows('SELECT matric FROM attendance_roster WHERE lower(class_name) = lower(?)', [s.class_name]);
    if (roster.length && !roster.some(r => r.matric === matric)) throw new Refusal('Your matric number is not on this class roster. See your class rep.');
    const existing = async () => {
      const rows = await dbRows('SELECT matric, status FROM attendance_records WHERE session_id = ? AND (matric = ? OR device = ?)', [s.id, matric, device]);
      const done = rows.find(r => r.matric === matric);
      if (done) return { already: true, status: done.status };
      if (rows.length) throw new Refusal('This phone has already checked in another student for this class.');
      return null;
    };
    const before = await existing();
    if (before) return before;
    if (accuracy > MAX_ACCURACY) throw new Refusal(`GPS signal is weak (±${Math.round(accuracy)}m). Turn on precise location, move near a window or door, and retry.`);
    const metres = distance(lat, lng, s.lat, s.lng);
    if (metres > s.radius + Math.min(accuracy, MAX_ALLOWANCE)) throw new Refusal(`You appear to be about ${Math.round(metres)}m from the lecture venue. Move inside the building and retry.`);
    const status = Number(s.minutes) > s.late_after ? 'Late' : 'Present';
    const added = await dbRows(`INSERT INTO attendance_records (session_id, name, matric, status, distance, accuracy, device, method)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'GPS') ON CONFLICT DO NOTHING RETURNING id`,
      [s.id, name, matric, status, Math.round(metres), Math.round(accuracy), device]);
    if (!added.length) return await existing(); // a simultaneous request got there first
    return { status };
  }

  async function mine(b) {
    const matric = matricOf(b.matric), device = clean(b.device, 60);
    // Only a phone that has checked in with this matric number may see its summary.
    const known = await dbRows('SELECT 1 FROM attendance_records WHERE matric = ? AND device = ? LIMIT 1', [matric, device]);
    if (!known.length) return { count: 0, late: 0, rate: null };
    const r = (await dbRows(`SELECT count(*) AS count, count(*) FILTER (WHERE status = 'Late') AS late FROM attendance_records WHERE matric = ?`, [matric]))[0];
    const t = (await dbRows(`SELECT count(*) AS total FROM attendance_sessions WHERE lower(class_name) IN
      (SELECT lower(s.class_name) FROM attendance_records a JOIN attendance_sessions s ON s.id = a.session_id WHERE a.matric = ?)`, [matric]))[0];
    return { count: Number(r.count), late: Number(r.late), rate: Number(t.total) ? Math.round(Number(r.count) / Number(t.total) * 100) : null };
  }

  // ---------- sign in ----------
  // Administrator: the website's admin username and password. Class rep: leave username empty, use the rep passcode.
  async function login(b, req) {
    const key = `login:${clientIp(req)}`;
    if (await tooMany(key, 10)) throw new Refusal('Too many failed sign-ins. Wait 15 minutes and try again.');
    const username = clean(b.username, 120), password = String(b.password || '').slice(0, 200);
    let role = null;
    if (username) {
      const rows = await dbRows('SELECT PasswordHash FROM PortalAdmins WHERE Username = ?', [username]);
      if (rows[0] && verifyPassword(password, rows[0].passwordhash)) role = 'admin';
    } else {
      const rows = await dbRows("SELECT value FROM attendance_settings WHERE key = 'rep_hash'");
      if (rows[0] && verifyPassword(password.trim(), rows[0].value)) role = 'rep';
    }
    if (!role) { await recordFailure(key); throw new Refusal('Wrong username or password.'); }
    const token = crypto.randomBytes(32).toString('base64url');
    await dbRows('DELETE FROM attendance_tokens WHERE expires_at < now()');
    await dbRows("INSERT INTO attendance_tokens (token_hash, role, expires_at) VALUES (?, ?, now() + interval '12 hours')", [tokenHash(token), role]);
    return { token, role };
  }

  // ---------- staff actions ----------
  async function start(b) {
    const f = {};
    for (const k of ['institution', 'faculty', 'department', 'level', 'className', 'course', 'venue']) f[k] = clean(b[k]);
    const num = v => (v === '' || v == null ? NaN : Number(v));
    const lat = num(b.lat), lng = num(b.lng), radius = num(b.radius), duration = num(b.duration), late = num(b.lateAfter);
    if (!f.className || !f.course || !f.venue) throw new Refusal('Enter class name, course and venue.');
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new Refusal('Capture valid venue coordinates.');
    if (!(radius >= 20 && radius <= 1000)) throw new Refusal('Radius must be 20 to 1000 metres.');
    if (!(duration >= 5 && duration <= 240)) throw new Refusal('Duration must be 5 to 240 minutes.');
    if (!(late >= 0 && late <= 240)) throw new Refusal('"Late after" must be 0 to 240 minutes.');
    const code = b.useCode ? String(crypto.randomInt(1000, 10000)) : '';
    await withTransaction(async q => {
      await q('SELECT pg_advisory_xact_lock(724012)');
      const open = await q('SELECT 1 FROM attendance_sessions WHERE lower(class_name) = lower(?) AND active AND ends_at > now()', [f.className]);
      if (open.rows.length) throw new Refusal('This class already has an open session. Close it first.');
      await q(`INSERT INTO attendance_sessions (id, institution, faculty, department, level, class_name, course, venue, lat, lng, radius, late_after, code, ends_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, now() + make_interval(mins => ?))`,
        [crypto.randomUUID(), f.institution, f.faculty, f.department, f.level, f.className, f.course, f.venue, lat, lng, Math.round(radius), Math.round(late), code, Math.round(duration)]);
    });
    return { code };
  }

  async function close(b) {
    const rows = await dbRows('UPDATE attendance_sessions SET active = false WHERE id = ? RETURNING id', [clean(b.sessionId, 60)]);
    if (!rows.length) throw new Refusal('Session not found.');
    return {};
  }

  async function dashboard() {
    return {
      sessions: await dbRows(`SELECT id, class_name AS "className", course, venue, radius, code, ends_at AS "endsAt"
        FROM attendance_sessions WHERE active AND ends_at > now() ORDER BY started_at DESC`),
      records: await dbRows(`SELECT a.session_id AS "sessionId", a.created_at AS date, s.class_name AS "className", s.course, a.name, a.matric,
        a.status, a.distance, a.accuracy, a.method FROM attendance_records a JOIN attendance_sessions s ON s.id = a.session_id ORDER BY a.id`),
      roster: await dbRows('SELECT class_name AS "className", name, matric FROM attendance_roster ORDER BY lower(class_name), name')
    };
  }

  async function addStudent(b) {
    const className = clean(b.className), name = clean(b.name, 80), matric = matricOf(b.matric);
    if (!className || !name || !matric) throw new Refusal('Enter class name, student name and matric number.');
    const rows = await dbRows('INSERT INTO attendance_roster (class_name, name, matric) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id', [className, name, matric]);
    if (!rows.length) throw new Refusal('Already on the roster.');
    return {};
  }

  async function removeStudent(b) {
    const rows = await dbRows('DELETE FROM attendance_roster WHERE lower(class_name) = lower(?) AND matric = ? RETURNING id', [clean(b.className), matricOf(b.matric)]);
    if (!rows.length) throw new Refusal('Student not found.');
    return {};
  }

  // For students whose phone GPS fails but who are seen in class.
  async function manual(b, role) {
    const name = clean(b.name, 80), matric = matricOf(b.matric);
    if (!name || !matric) throw new Refusal('Enter student name and matric number.');
    const s = await sessionById(b.sessionId);
    if (!s || !s.is_open) throw new Refusal('Session is closed.');
    const rows = await dbRows(`INSERT INTO attendance_records (session_id, name, matric, status, method)
      VALUES (?, ?, ?, 'Present', ?) ON CONFLICT DO NOTHING RETURNING id`, [s.id, name, matric, `Manual (${role})`]);
    if (!rows.length) throw new Refusal('Already marked.');
    return {};
  }

  async function setRepPasscode(b) {
    const passcode = String(b.passcode || '').trim();
    if (passcode.length < 8 || passcode.length > 100) throw new Refusal('The class rep passcode must be at least 8 characters.');
    await dbRows(`INSERT INTO attendance_settings (key, value) VALUES ('rep_hash', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [hashPassword(passcode)]);
    await dbRows("DELETE FROM attendance_tokens WHERE role = 'rep'");
    return {};
  }

  const open = { sessions, checkin, mine, login };
  const staff = { start, close, dashboard, addStudent, manual, removeStudent, setRepPasscode };
  const adminOnly = ['removeStudent', 'setRepPasscode'];
  const has = (map, key) => Object.prototype.hasOwnProperty.call(map, key);

  // A safe explanation for the screen: never includes addresses, usernames or passwords.
  function reason(error) {
    const code = String(error.code || ''), message = String(error.message || '');
    if (message.startsWith('Set DATABASE_URL')) return 'No database is connected: add DATABASE_URL in Vercel, then redeploy.';
    if (code === 'ERR_INVALID_URL') return 'DATABASE_URL is not a valid database address.';
    if (code === '28P01' || code === '28000') return 'The database rejected the username or password in DATABASE_URL.';
    if (code === '3D000') return 'The database named in DATABASE_URL does not exist.';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'The database address was not found. It may be deleted, or be an internal address that Vercel cannot reach.';
    if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ECONNRESET' || /timeout|terminated/i.test(message)) return 'The database did not respond. It may be paused, expired or deleted.';
    return `Database error${/^[A-Z0-9_]{2,30}$/.test(code) ? ' ' + code : ''}.`;
  }

  return async function handle(req, res, pathname) {
    if (pathname !== '/api/attendance') return false;
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'Use POST.' }); return true; }
    try {
      const b = (await parseBody(req)) || {};
      await ensureSchema();
      let result;
      if (has(open, b.action)) {
        result = await open[b.action](b, req);
      } else if (has(staff, b.action)) {
        const rows = await dbRows('SELECT role FROM attendance_tokens WHERE token_hash = ? AND expires_at > now()', [tokenHash(String(b.token || ''))]);
        if (!rows.length) throw new Refusal('Please sign in again.', { signedOut: true });
        const role = rows[0].role;
        if (adminOnly.includes(b.action) && role !== 'admin') throw new Refusal('Only the administrator can do this.');
        result = await staff[b.action](b, role);
      } else {
        throw new Refusal('Unknown request.');
      }
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      if (error instanceof Refusal) {
        sendJson(res, 200, { ok: false, error: error.message, ...error.extra });
      } else {
        console.error('Attendance error:', error.code || '', error.message);
        sendJson(res, 500, { ok: false, error: `The attendance server could not use the database. ${reason(error)}` });
      }
    }
    return true;
  };
};
