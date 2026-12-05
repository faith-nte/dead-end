import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bookingService, bookingDays, BookingError } from './calendar.mjs';
import { defaultSchedule, importContacts, openStore } from './store.mjs';

const schedule = { ...defaultSchedule, start:'09:00', end:'12:00', before:0, after:0, notice:0 };
const connection = { target:'appointments', conflicts:['personal'] };
const monday = '2027-03-29';
const at = (time) => monday + 'T' + time + ':00.000Z';
const request = (time = '08:00') => ({ id:randomUUID(), name:'Test contact', email:'test@example.invalid', start:at(time) });

function database(t) {
  const folder = mkdtempSync(join(tmpdir(), 'fenn-crm-test-'));
  const db = openStore(folder);
  t.after(() => { db.close(); rmSync(folder,{ recursive:true, force:true }); });
  return db;
}

test('re-import uses the original HighLevel ID and preserves prior notes', (t) => {
  const db = database(t);
  const sample = { id:'contact-source', firstName:'Ada', email:'CONTACT@EXAMPLE.INVALID', notes:[{ body:'Test' }] };
  assert.deepEqual(importContacts(db,[sample]),{ total:1, added:1, updated:0 });
  const original = db.prepare('SELECT * FROM contacts').get();
  assert.deepEqual(importContacts(db,{ contacts:[{ id:sample.id, firstName:'Ada', email:'contact@example.invalid' }] }),
    { total:1, added:0, updated:1 });
  const current = db.prepare('SELECT * FROM contacts').get();
  assert.equal(current.id,original.id);
  assert.equal(JSON.parse(current.archive).notes[0].body,'Test');
});

test('London daylight saving and selected Google conflict calendars affect slots', async (t) => {
  const db = database(t);
  const clock = () => Date.parse(monday + 'T07:00:00Z');
  const google = { busy:async (choice) => {
    assert.deepEqual(choice,connection);
    return [{ start:Date.parse(at('08:30')), end:Date.parse(at('09:00')) }];
  } };
  const available = await bookingService(db,google,{clock}).availability(monday,schedule,connection);
  assert.equal(available[0].start,at('08:00'));
  assert(!available.some((slot) => slot.start === at('08:30')));
  assert.equal(bookingDays(schedule,clock()).length,60);
});

test('concurrent submissions reserve one slot and a retry returns the same event', async (t) => {
  const db = database(t);
  let insertions = 0;
  const google = {
    busy:async () => [],
    insertEvent:async (target,event) => {
      assert.equal(target,connection.target);
      assert.equal(event.attendees[0].email,'test@example.invalid');
      insertions++;
    },
  };
  const service = bookingService(db,google,{ clock:() => Date.parse(monday + 'T07:00:00Z') });
  const booking = request();
  const [first,second] = await Promise.allSettled([service.book(booking,schedule,connection), service.book(request(),schedule,connection)]);
  assert.equal(first.value.state,'confirmed');
  assert.equal(second.reason.status,409);
  assert.deepEqual(await service.book(booking,schedule,connection),first.value);
  assert.equal(insertions,1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM contacts').get().count,1);
});

test('booking rechecks Google before creating the event and releases a slot that becomes busy', async (t) => {
  const db = database(t);
  const busy = [{ start:Date.parse(at('08:00')), end:Date.parse(at('08:30')) }];
  const google = { busy:async () => busy, insertEvent:async () => assert.fail('Busy slot must not create an event') };
  const service = bookingService(db,google,{clock:() => Date.parse(monday + 'T07:00:00Z')});
  await assert.rejects(service.book(request(),schedule,connection), (error) => error instanceof BookingError && error.status === 409);
  assert.equal(db.prepare('SELECT state FROM bookings').get().state,'released');
});

test('retries reconcile a Google event already created after an interrupted request', async (t) => {
  const db = database(t);
  const booking = request();
  let saved;
  const google = {
    busy:async () => [],
    insertEvent:async (_,event) => { saved = event; throw new BookingError(503,'Interrupted'); },
    getEvent:async (_,id) => saved?.id === id ? saved : null,
  };
  const service = bookingService(db,google,{ clock:() => Date.parse(monday + 'T07:00:00Z') });
  await assert.rejects(service.book(booking,schedule,connection), { status:503 });
  assert.equal((await service.book(booking,schedule,connection)).state,'confirmed');
});
