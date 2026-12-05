import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openStore, defaultDataDir, defaultSchedule, setting, saveSetting, importArchive, importContacts, slug } from './store.mjs';
import { bookingService, bookingDays, scheduleFromInput, BookingError } from './calendar.mjs';
import { googleCalendar } from './google.mjs';

process.umask(0o077);
const port = Number(process.env.CRM_PORT ?? 4310);
const bind = process.env.CRM_BIND ?? '127.0.0.1';
const origin = new URL(process.env.CRM_URL ?? `http://localhost:${port}`).origin;
const demo = process.env.CRM_DEMO === '1';
if (bind !== '127.0.0.1' && (demo || !origin.startsWith('https://') || !process.env.CRM_ADMIN_PASSWORD)) {
  throw new Error('A non-loopback server needs an HTTPS public URL and an explicit admin password. Demo mode binds to loopback only.');
}
if (demo && !process.env.CRM_DATA_DIR) throw new Error('Demo mode needs a separate CRM_DATA_DIR for test contacts and bookings.');
const db = openStore();

function localSecret(filename) {
  const file = resolve(defaultDataDir, filename);
  try { writeFileSync(file, randomBytes(24).toString('base64url'), { flag:'wx', mode:0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return readFileSync(file, 'utf8').trim();
}

const adminPassword = process.env.CRM_ADMIN_PASSWORD || localSecret('admin-password');
const sha = (text) => createHash('sha256').update(text).digest();
const expectedAdmin = sha('admin:' + adminPassword);
const google = googleCalendar(db, {
  clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  redirect: origin + '/admin/google/callback',
}, localSecret('calendar-encryption-key'));
const bookings = bookingService(db, google, { demo });
const getSchedule = () => setting(db, 'schedule', { ...defaultSchedule, enabled: demo });
const getConnection = () => setting(db, 'googleCalendars');
const attempts = new Map();

function auth(request, response) {
  const raw = request.headers.authorization;
  const supplied = raw?.startsWith('Basic ') ? Buffer.from(raw.slice(6), 'base64') : Buffer.alloc(0);
  if (timingSafeEqual(expectedAdmin, sha(supplied))) return true;
  response.setHeader('WWW-Authenticate', 'Basic realm="Fenn Digital CRM", charset="UTF-8"');
  response.writeHead(401, { 'Content-Type':'text/plain; charset=utf-8' }).end('Sign in to Fenn Digital CRM.');
  return false;
}

function json(response, data, status = 200) {
  response.writeHead(status, { 'Content-Type':'application/json; charset=utf-8' }).end(JSON.stringify(data));
}

async function input(request, maximum = 16_384) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new BookingError(415, 'Send a JSON request.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw new BookingError(413, 'That request is too large.');
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object') throw new Error('Expected object');
    return parsed;
  } catch { throw new BookingError(400, 'The request does not contain valid JSON.'); }
}

function maxAttempts(request) {
  const cutoff = Date.now() - 60_000;
  for (const [ip, entry] of attempts) if (entry.first < cutoff) attempts.delete(ip);
  const ip = request.socket.remoteAddress ?? '';
  const entry = attempts.get(ip) ?? { count:0, first:Date.now() };
  if (++entry.count > 25) throw new BookingError(429, 'Too many booking attempts. Please wait a minute.');
  attempts.set(ip, entry);
}

function staticFile(response, file, type) {
  response.writeHead(200, { 'Content-Type':type }).end(readFileSync(new URL('./public/' + file, import.meta.url)));
}

function redirect(response, target) { response.writeHead(302, { Location:target }).end(); }
const protectedPath = (path) => path === '/admin' || path.startsWith('/admin/');
const bookingPaths = new Set(['/book', '/book/' + slug, '/widget/bookings/' + slug]);

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control','no-store');
  response.setHeader('X-Content-Type-Options','nosniff');
  response.setHeader('Referrer-Policy','no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'");
  const url = new URL(request.url, origin);
  const path = url.pathname;
  const method = request.method;
  try {
    if (protectedPath(path) && !auth(request, response)) return;
    if (method === 'POST' && request.headers.origin && request.headers.origin !== origin &&
      !(bind === '127.0.0.1' && request.headers.origin === `http://127.0.0.1:${port}`)) {
      throw new BookingError(403, 'Open the form from the CRM’s own address.');
    }
    if (method === 'GET') {
      if (path === '/') return redirect(response, '/admin/');
      if (path === '/admin') return redirect(response, '/admin/');
      if (path === '/admin/' || path === '/admin/calendar') return staticFile(response, 'admin.html','text/html; charset=utf-8');
      if (bookingPaths.has(path)) return staticFile(response, 'booking.html','text/html; charset=utf-8');
      if (path === '/health') return json(response, { ok:true });
      if (['/styles.css','/booking.js','/admin.js'].includes(path)) return staticFile(response, path.slice(1), path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');

      if (path === '/admin/google/connect') return redirect(response, google.startAuthorization());
      if (path === '/admin/google/callback') {
        try {
          await google.finishAuthorization(url.searchParams.get('state'), url.searchParams.get('code'));
          return redirect(response, '/admin/calendar?google=connected');
        } catch (error) {
          if (!(error instanceof BookingError)) throw error;
          return redirect(response, '/admin/calendar?google=failed');
        }
      }
      if (path === '/admin/api/settings') return json(response, {
        schedule:getSchedule(), connection:getConnection(), configured:google.configured, connected:google.connected(), demo, slug,
      });
      if (path === '/admin/api/google-calendars') return json(response, await google.list());
      if (path === '/admin/api/appointments') return json(response, db.prepare(
        "SELECT id,name,email,notes,starts,ends,state FROM bookings WHERE state <> 'released' ORDER BY starts DESC LIMIT 250").all());
      if (path === '/admin/api/contacts') {
        const search = (url.searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 200);
        const filter = "WHERE instr(lower(name),?) OR instr(email,?) OR instr(phone,?) OR instr(lower(tags),?)";
        const args = [search, search, search, search];
        const offset = Math.min(100_000, Math.max(0, Number.parseInt(url.searchParams.get('offset'), 10) || 0));
        const count = db.prepare('SELECT count(*) AS total FROM contacts ' + filter).get(...args).total;
        const rows = db.prepare('SELECT id,name,email,phone,tags FROM contacts ' + filter + ' ORDER BY name COLLATE NOCASE,id LIMIT 50 OFFSET ?')
          .all(...args, offset).map((row) => ({ ...row, tags:JSON.parse(row.tags) }));
        return json(response, { contacts:rows, total:count, offset });
      }
      if (path.startsWith('/admin/api/contacts/')) {
        const id = path.split('/').at(-1);
        const row = db.prepare('SELECT id,name,email,phone,tags,archive FROM contacts WHERE id=?').get(id);
        if (!row) throw new BookingError(404, 'Contact not found.');
        const source = row.archive ? JSON.parse(row.archive) : {};
        return json(response, { id, notes:source.notes ?? [], tasks:source.tasks ?? [], company:source.companyName || source.businessName || '', dnd:source.dnd });
      }
      if (path === '/api/booking') {
        const schedule = getSchedule();
        const ready = schedule.enabled && (demo || (google.connected() && Boolean(getConnection())));
        return json(response, { title:schedule.title, timeZone:schedule.timezone,
          duration:schedule.duration, days:ready ? bookingDays(schedule) : [], ready, demo });
      }
      if (path === '/api/availability') {
        const schedule = getSchedule(), connection = getConnection();
        if (!schedule.enabled || (!demo && (!google.connected() || !connection))) {
          throw new BookingError(503, 'Online booking is currently unavailable.');
        }
        return json(response, await bookings.availability(url.searchParams.get('date') ?? '', schedule, connection));
      }
    }
    if (method === 'POST') {
      if (path === '/admin/api/import-archive') return json(response, importArchive(db));
      if (path === '/admin/api/import') {
        const data = await input(request, 8_000_000);
        try { return json(response, importContacts(db, data)); }
        catch (error) {
          if (!error.code) throw new BookingError(400, error.message);
          throw error;
        }
      }
      if (path === '/admin/api/settings') {
        const schedule = scheduleFromInput(await input(request), getSchedule());
        if (schedule.enabled && !demo && (!google.connected() || !getConnection())) {
          throw new BookingError(400, 'Connect Google Calendar and save your calendar choices before enabling booking.');
        }
        saveSetting(db, 'schedule', schedule);
        return json(response, schedule);
      }
      if (path === '/admin/api/google-calendars') {
        const payload = await input(request);
        const calendars = await google.list();
        if (!calendars.some((item) => item.id === payload.target && item.writable) ||
          !Array.isArray(payload.conflicts) || payload.conflicts.length > 49 ||
          payload.conflicts.some((id) => !calendars.some((item) => item.id === id))) {
          throw new BookingError(400, 'Choose a writable booking calendar and valid conflict calendars.');
        }
        const connection = { target:payload.target, conflicts:[...new Set(payload.conflicts)] };
        await google.busy(connection, Date.now(), Date.now() + 60_000);
        saveSetting(db, 'googleCalendars', connection);
        return json(response, connection);
      }
      if (path === '/api/bookings') {
        maxAttempts(request);
        const schedule = getSchedule(), connection = getConnection();
        if (!schedule.enabled || (!demo && (!google.connected() || !connection))) {
          throw new BookingError(503, 'Online booking is currently unavailable.');
        }
        return json(response, await bookings.book(await input(request), schedule, connection), 201);
      }
    }
    return json(response, { error:'Page not found.' }, 404);
  } catch (error) {
    if (!(error instanceof BookingError)) console.error('CRM request failed:', error.code || error.name);
    if (!response.headersSent) return json(response, {
      error:error instanceof BookingError ? error.message : 'Something went wrong. Please try again.',
    }, error instanceof BookingError ? error.status : 500);
  }
});

server.listen(port, bind, () => {
  console.log(`Fenn CRM admin ${origin}/admin/`);
  console.log(`Booking page ${origin}/book/${slug}`);
  if (!process.env.CRM_ADMIN_PASSWORD) console.log('Admin username: admin. Local password file:', resolve(defaultDataDir,'admin-password'));
});
