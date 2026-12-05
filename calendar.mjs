import { createHash } from 'node:crypto';
import { atomic } from './store.mjs';

const minute = 60_000;
const dayMs = 86_400_000;
const formatters = new Map();

function formatter(zone) {
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }));
  }
  return formatters.get(zone);
}

function partsAt(ms, zone) {
  return Object.fromEntries(formatter(zone).formatToParts(ms).map(({ type, value }) => [type, value]));
}

export function localDate(ms, zone) {
  const p = partsAt(ms, zone);
  return [p.year, p.month, p.day].join('-');
}

function dayStart(day) {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day + 'T00:00:00Z') : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== day) {
    throw new BookingError(400, 'Choose a valid date.');
  }
  return time;
}

function offsetDay(day, count) {
  return new Date(dayStart(day) + count * dayMs).toISOString().slice(0, 10);
}

function atLocalTime(day, mins, zone) {
  const target = dayStart(day) + mins * minute;
  let candidate = target;
  for (let i = 0; i < 4; i++) {
    const p = partsAt(candidate, zone);
    const displayed = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
    if (displayed === target) return candidate;
    candidate += target - displayed;
  }
  return null;
}

function clockMins(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new BookingError(400, 'Use valid opening and closing times.');
  }
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export class BookingError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function scheduleFromInput(input, current) {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 100) throw new BookingError(400, 'Enter an appointment name up to 100 characters.');
  let timezone;
  try { timezone = formatter(input.timezone).resolvedOptions().timeZone; }
  catch { throw new BookingError(400, 'Enter a valid time zone, such as Europe/London.'); }
  if (!input.timezone || typeof input.timezone !== 'string') throw new BookingError(400, 'Enter a time zone.');
  if (!Array.isArray(input.days) || !input.days.length || input.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    throw new BookingError(400, 'Select at least one working day.');
  }
  const limits = { duration:[5,180], interval:[5,180], notice:[0,10080], before:[0,180], after:[0,180], horizon:[1,90] };
  const times = Object.fromEntries(Object.entries(limits).map(([key, [min,max]]) => {
    const val = input[key];
    if (!Number.isInteger(val) || val < min || val > max) throw new BookingError(400, `Check the ${key} setting.`);
    return [key, val];
  }));
  if (clockMins(input.end) - clockMins(input.start) < times.duration) {
    throw new BookingError(400, 'Working hours must allow at least one appointment.');
  }
  return { ...current, ...times, title, timezone, start: input.start, end: input.end, days: [...new Set(input.days)], enabled: input.enabled === true };
}

function candidates(day, schedule, now) {
  const date = dayStart(day);
  const today = localDate(now, schedule.timezone);
  if (day < today || day > offsetDay(today, schedule.horizon - 1) || !schedule.days.includes(new Date(date).getUTCDay())) return [];
  const output = [];
  for (let mins = clockMins(schedule.start); mins + schedule.duration <= clockMins(schedule.end); mins += schedule.interval) {
    const start = atLocalTime(day, mins, schedule.timezone);
    const end = atLocalTime(day, mins + schedule.duration, schedule.timezone);
    if (start === null || end !== start + schedule.duration * minute || start <= now || start < now + schedule.notice * minute) continue;
    output.push({ start, end, from: start - schedule.before * minute, until: end + schedule.after * minute });
  }
  return output;
}

const overlaps = (a, b, c, d) => a < d && b > c;

function localBlocks(db, from, until) {
  return db.prepare("SELECT blocked_from AS start, blocked_until AS end FROM bookings WHERE state <> 'released' AND blocked_from < ? AND blocked_until > ?")
    .all(until, from);
}

export function bookingDays(schedule, now = Date.now()) {
  const today = localDate(now, schedule.timezone);
  return Array.from({ length:schedule.horizon }, (_, index) => {
    const date = offsetDay(today, index);
    return { date, working: candidates(date, schedule, now).length > 0 };
  });
}

export function bookingService(db, google, { demo = false, clock = Date.now } = {}) {
  async function availability(day, schedule, connection) {
    const options = candidates(day, schedule, clock());
    if (!options.length) return [];
    const from = options[0].from;
    const until = options.at(-1).until;
    const external = demo ? [] : await google.busy(connection, from, until);
    if (!demo) await reconcile(from, until);
    const local = localBlocks(db, from, until);
    return options.filter((option) =>
      !external.some((block) => overlaps(option.from, option.until, block.start, block.end))
      && !local.some((block) => overlaps(option.from, option.until, block.start, block.end)))
      .map((option) => ({ start: new Date(option.start).toISOString(), end: new Date(option.end).toISOString() }));
  }

  const get = db.prepare('SELECT * FROM bookings WHERE id = ?');
  const release = db.prepare("UPDATE bookings SET state='released' WHERE id=? AND state='pending'");
  const eventId = (id) => createHash('sha256').update('fenn-booking:' + id).digest('hex');
  const result = (row) => ({ id: row.id, start: new Date(row.starts).toISOString(), end: new Date(row.ends).toISOString(), state: row.state, demo });

  function finish(id) {
    return atomic(db, () => {
      const current = get.get(id);
      if (current.state === 'confirmed') return result(current);
      const matches = db.prepare('SELECT id FROM contacts WHERE email=? LIMIT 2').all(current.email);
      let contact = matches.length === 1 ? matches[0].id : null;
      if (matches.length === 0) {
        contact = id;
        db.prepare("INSERT INTO contacts VALUES (?,NULL,?,?,'','[]',NULL)").run(contact, current.name, current.email);
      }
      db.prepare("UPDATE bookings SET contact_id=?,state='confirmed' WHERE id=?").run(contact, id);
      return result(get.get(id));
    });
  }

  async function reconcile(from, until) {
    const stale = db.prepare(
      "SELECT id,calendar FROM bookings WHERE state='pending' AND created_at<? AND blocked_from<? AND blocked_until>? LIMIT 5"
    ).all(clock() - 120_000, until, from);
    for (const row of stale) {
      const prior = await google.getEvent(row.calendar, eventId(row.id));
      if (prior?.extendedProperties?.private?.fennCrmBookingId === row.id && prior.status !== 'cancelled') finish(row.id);
      else if (!prior || prior.status === 'cancelled') release.run(row.id);
    }
  }

  async function book(input, schedule, connection) {
    const id = input.id;
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    const notes = typeof input.notes === 'string' ? input.notes.trim() : '';
    const starts = typeof input.start === 'string' ? Date.parse(input.start) : NaN;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
      !name || name.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      notes.length > 500 || !Number.isFinite(starts)) {
      throw new BookingError(400, 'Check your name, email, and appointment time.');
    }

    const { row, fresh } = atomic(db, () => {
      const existing = get.get(id);
      if (existing) {
        if (existing.email !== email || existing.starts !== starts || existing.name !== name || existing.notes !== notes) {
          throw new BookingError(409, 'Start a new booking to change those details.');
        }
        if (existing.state === 'released') throw new BookingError(409, 'That time is no longer available. Choose another.');
        return { row: existing, fresh: false };
      }
      const slot = candidates(localDate(starts, schedule.timezone), schedule, clock()).find((item) => item.start === starts);
      if (!slot || localBlocks(db, slot.from, slot.until).length) throw new BookingError(409, 'That time is no longer available. Choose another.');
      db.prepare("INSERT INTO bookings VALUES (?,NULL,?,?,?,?,?,?,?,'pending',?,?)")
        .run(id, name, email, notes, slot.start, slot.end, slot.from, slot.until, demo ? 'demo' : connection.target, clock());
      return { row: get.get(id), fresh: true };
    });
    if (row.state === 'confirmed' || demo) return row.state === 'confirmed' ? result(row) : finish(id);

    const googleId = eventId(id);
    if (!fresh) {
      const prior = await google.getEvent(row.calendar, googleId);
      if (prior?.extendedProperties?.private?.fennCrmBookingId === id && prior.status !== 'cancelled') return finish(id);
      if (clock() - row.created_at < 120_000 || (prior && prior.status !== 'cancelled')) {
        throw new BookingError(503, 'We’re checking this appointment. Retry the same booking in a moment.');
      }
      release.run(id);
      throw new BookingError(409, 'The appointment could not be confirmed. Choose an available time.');
    }

    let busy;
    try { busy = await google.busy(connection, row.blocked_from, row.blocked_until); }
    catch (error) { release.run(id); throw error; }
    if (busy.some((block) => overlaps(row.blocked_from, row.blocked_until, block.start, block.end))) {
      release.run(id);
      throw new BookingError(409, 'That time has just become busy. Choose another.');
    }
    await google.insertEvent(row.calendar, {
      id: googleId, summary: schedule.title,
      description: ['Booked by ' + row.name, row.notes].filter(Boolean).join('\n\n'),
      start: { dateTime: new Date(row.starts).toISOString(), timeZone: schedule.timezone },
      end: { dateTime: new Date(row.ends).toISOString(), timeZone: schedule.timezone },
      attendees: [{ email: row.email, displayName: row.name }],
      extendedProperties: { private: { fennCrmBookingId: row.id } },
    });
    return finish(id);
  }

  return { availability, book };
}
