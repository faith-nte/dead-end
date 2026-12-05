import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const home = fileURLToPath(new URL('.', import.meta.url));
const archive = process.env.CRM_HIGHLEVEL_ARCHIVE ? resolve(process.env.CRM_HIGHLEVEL_ARCHIVE) : resolve(home, '../Goal 11, archive');
export const defaultDataDir = process.env.CRM_DATA_DIR ? resolve(process.env.CRM_DATA_DIR) : resolve(home, '.data');
export const slug = 'freedom-15-website';

export function openStore(directory = defaultDataDir) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(directory, 'crm.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY, source_id TEXT UNIQUE, name TEXT NOT NULL,
      email TEXT NOT NULL, phone TEXT NOT NULL, tags TEXT NOT NULL, archive TEXT
    );
    CREATE INDEX IF NOT EXISTS contacts_email ON contacts(email);
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY, contact_id TEXT REFERENCES contacts(id), name TEXT NOT NULL,
      email TEXT NOT NULL, notes TEXT NOT NULL, starts INTEGER NOT NULL, ends INTEGER NOT NULL,
      blocked_from INTEGER NOT NULL, blocked_until INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','confirmed','released')),
      calendar TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bookings_time ON bookings(blocked_from, blocked_until);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_requests (state TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  return db;
}

export function atomic(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function setting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function saveSetting(db, key, value) {
  db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value));
}

export const defaultSchedule = {
  title: '30-minute website consultation',
  timezone: 'Europe/London',
  duration: 30,
  interval: 30,
  before: 15,
  after: 15,
  notice: 60,
  horizon: 60,
  start: '09:00',
  end: '17:00',
  days: [1, 2, 3, 4, 5],
  enabled: false,
};

export function importContacts(db, source, { includeHistory = false, expectedLocation = process.env.CRM_HIGHLEVEL_LOCATION_ID } = {}) {
  const list = Array.isArray(source) ? source : source?.contacts;
  if (!Array.isArray(list) || list.length > 10000) throw new Error('Choose a HighLevel contacts JSON export with up to 10,000 records.');
  const records = list.map((row) => {
    if (!row || typeof row !== 'object' || typeof (row.id ?? row._id) !== 'string') {
      throw new Error('Every imported contact needs a HighLevel ID.');
    }
    const sourceId = row.id ?? row._id;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sourceId)) throw new Error('An imported contact has an invalid ID.');
    const location = row.locationId ?? '';
    if (typeof location !== 'string' || (location && !/^[A-Za-z0-9_-]{1,128}$/.test(location))) {
      throw new Error('An imported contact has an invalid HighLevel location ID.');
    }
    const clean = (value) => String(value ?? '').trim();
    const name = clean(row.contactName) || [clean(row.firstName), clean(row.lastName)].filter(Boolean).join(' ')
      || clean(row.email) || 'Unnamed contact';
    const tags = Array.isArray(row.tags) ? row.tags.filter((tag) => typeof tag === 'string') : [];
    const extra = includeHistory ? {
      notes: archivedFile(`crm/contact-notes-${sourceId}.json`)?.notes ?? [],
      tasks: archivedFile(`crm/contact-tasks-${sourceId}.json`)?.tasks ?? [],
    } : {};
    return { sourceId, location, name, email: clean(row.email).toLowerCase(), phone: clean(row.phone), tags, original: { ...row, ...extra } };
  });
  const ids = new Set(records.map((r) => r.sourceId));
  if (ids.size !== records.length) throw new Error('The import has duplicate HighLevel contact IDs.');

  return atomic(db, () => {
    const previousLocation = setting(db, 'highLevelLocation');
    const locations = new Set(records.map((record) => record.location).filter(Boolean));
    if (previousLocation) locations.add(previousLocation);
    if (expectedLocation) locations.add(expectedLocation);
    if (locations.size > 1) throw new Error('This export contains a contact from a different HighLevel location.');
    if (locations.size && !previousLocation) saveSetting(db, 'highLevelLocation', locations.values().next().value);
    const byId = db.prepare('SELECT id, archive FROM contacts WHERE source_id = ?');
    const byEmail = db.prepare("SELECT id FROM contacts WHERE email = ? AND email <> '' AND source_id IS NULL LIMIT 2");
    const insert = db.prepare('INSERT INTO contacts VALUES (?,?,?,?,?,?,?)');
    const update = db.prepare('UPDATE contacts SET source_id=?,name=?,email=?,phone=?,tags=?,archive=? WHERE id=?');
    let added = 0;
    for (const r of records) {
      const prior = byId.get(r.sourceId);
      const candidates = prior ? [] : byEmail.all(r.email);
      const id = prior?.id ?? (candidates.length === 1 ? candidates[0].id : null);
      const original = { ...(prior?.archive ? JSON.parse(prior.archive) : {}), ...r.original };
      const values = [r.sourceId, r.name, r.email, r.phone, JSON.stringify(r.tags), JSON.stringify(original)];
      if (id) update.run(...values, id);
      else {
        insert.run(randomUUID(), ...values);
        added++;
      }
    }
    return { total: records.length, added, updated: records.length - added };
  });
}

function archivedFile(filename) {
  try { return JSON.parse(readFileSync(resolve(archive, filename), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function importArchive(db) {
  const expectedLocation = process.env.CRM_HIGHLEVEL_LOCATION_ID ?? archivedFile('account/location.json')?.location?.id;
  return importContacts(db, archivedFile('crm/contacts.json'), { includeHistory: true, expectedLocation });
}
