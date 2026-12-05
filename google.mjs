import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { atomic, setting, saveSetting } from './store.mjs';
import { BookingError } from './calendar.mjs';

const calendarApi = 'https://www.googleapis.com/calendar/v3';
const endpoint = 'https://oauth2.googleapis.com/token';
const scopes = [
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.freebusy',
  'https://www.googleapis.com/auth/calendar.events',
];

export function googleCalendar(db, credentials, secret) {
  const { clientId, clientSecret, redirect } = credentials;
  const configured = Boolean(clientId && clientSecret);
  const key = createHash('sha256').update(secret).digest();
  let refreshing;

  const unavailable = () => new BookingError(503, 'Calendar availability could not be verified. Please try again shortly.');

  function seal(tokens) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    return Buffer.concat([nonce, cipher.update(JSON.stringify(tokens)), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }

  function tokens() {
    const stored = setting(db, 'googleTokens');
    if (!stored) return null;
    const packed = Buffer.from(stored, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(packed.subarray(12, -16)), decipher.final()]));
  }

  async function tokenRequest(parameters) {
    const response = await fetch(endpoint, {
      method: 'POST',
      body: new URLSearchParams({ ...parameters, client_id: clientId, client_secret: clientSecret }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => { throw unavailable(); });
    if (!response.ok) throw unavailable();
    return response.json();
  }

  function startAuthorization() {
    if (!configured) throw new BookingError(503, 'Add the Google OAuth client ID and secret to the server configuration first.');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    db.prepare('DELETE FROM oauth_requests WHERE expires < ?').run(Date.now());
    db.prepare('INSERT INTO oauth_requests VALUES (?,?,?)').run(state, verifier, Date.now() + 600_000);
    const params = new URLSearchParams({
      client_id: clientId, redirect_uri: redirect, response_type: 'code', access_type: 'offline',
      prompt: 'consent', scope: scopes.join(' '), state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + params;
  }

  async function finishAuthorization(state, code) {
    const request = atomic(db, () => {
      const row = db.prepare('SELECT * FROM oauth_requests WHERE state = ?').get(state);
      if (row) db.prepare('DELETE FROM oauth_requests WHERE state = ?').run(state);
      return row;
    });
    if (!request || request.expires < Date.now() || !code) throw new BookingError(400, 'Google sign-in expired or was canceled. Return to Calendar and try again.');
    const received = await tokenRequest({
      code, redirect_uri: redirect, code_verifier: request.verifier, grant_type: 'authorization_code',
    });
    const granted = new Set((received.scope ?? '').split(' '));
    if (!received.refresh_token || !scopes.every((scope) => granted.has(scope))) {
      throw new BookingError(400, 'Google did not grant all required Calendar permissions. Reconnect and allow all requested Calendar access.');
    }
    atomic(db, () => {
      saveSetting(db, 'googleTokens', seal({ ...received, expires: Date.now() + received.expires_in * 1000 }));
      saveSetting(db, 'googleCalendars', null);
    });
  }

  async function accessToken(forceRefresh = false) {
    const current = tokens();
    if (!configured || !current) throw unavailable();
    if (!forceRefresh && current.expires > Date.now() + 60_000) return current.access_token;
    if (!refreshing) {
      refreshing = (async () => {
        const updated = await tokenRequest({ grant_type: 'refresh_token', refresh_token: current.refresh_token });
        const merged = { ...current, ...updated, expires: Date.now() + updated.expires_in * 1000 };
        saveSetting(db, 'googleTokens', seal(merged));
        return merged.access_token;
      })().finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  async function request(path, { method = 'GET', body, allow = [] } = {}) {
    const run = (access) => fetch(calendarApi + path, {
      method, headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12_000),
    }).catch(() => { throw unavailable(); });
    let response = await run(await accessToken());
    if (response.status === 401) response = await run(await accessToken(true));
    if (allow.includes(response.status)) return { status: response.status, data: null };
    if (!response.ok) throw unavailable();
    return { status: response.status, data: await response.json() };
  }

  async function list() {
    let cursor;
    const items = [];
    do {
      const query = new URLSearchParams({ maxResults: '250' });
      if (cursor) query.set('pageToken', cursor);
      const { data } = await request('/users/me/calendarList?' + query);
      items.push(...(data.items ?? []).map(({ id, summary, primary, accessRole }) =>
        ({ id, summary, primary: Boolean(primary), writable: ['owner', 'writer'].includes(accessRole) })));
      cursor = data.nextPageToken;
    } while (cursor);
    return items;
  }

  async function busy(connection, from, until) {
    const ids = [...new Set([connection.target, ...connection.conflicts])];
    const { data } = await request('/freeBusy', {
      method: 'POST',
      body: { timeMin: new Date(from).toISOString(), timeMax: new Date(until).toISOString(), items: ids.map((id) => ({ id })) },
    });
    return ids.flatMap((id) => {
      const entry = data.calendars?.[id];
      if (!entry || entry.errors?.length || !Array.isArray(entry.busy)) throw unavailable();
      return entry.busy.map((item) => {
        const start = Date.parse(item.start), end = Date.parse(item.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw unavailable();
        return { start, end };
      });
    });
  }

  function eventPath(calendar) { return '/calendars/' + encodeURIComponent(calendar) + '/events'; }
  async function getEvent(calendar, id) {
    const { data } = await request(eventPath(calendar) + '/' + encodeURIComponent(id), { allow: [404, 410] });
    return data;
  }
  async function insertEvent(calendar, event) {
    const response = await request(eventPath(calendar) + '?sendUpdates=all', { method: 'POST', body: event, allow:[409] });
    if (response.status !== 409) return response.data;
    const prior = await getEvent(calendar, event.id);
    if (prior?.extendedProperties?.private?.fennCrmBookingId !== event.extendedProperties.private.fennCrmBookingId || prior.status === 'cancelled') {
      throw unavailable();
    }
    return prior;
  }

  return { configured, connected: () => configured && Boolean(setting(db, 'googleTokens')),
    startAuthorization, finishAuthorization, list, busy, getEvent, insertEvent };
}
