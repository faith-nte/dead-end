const el = (id) => document.getElementById(id);
const path = location.pathname;
const isCalendar = path === '/admin/calendar';

async function api(segment, data) {
  const response = await fetch('/admin/api/' + segment, data === undefined ? {} : {
    method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function cell(text) {
  const item = document.createElement('td');
  item.textContent = text;
  return item;
}

function status(id, message, failed = false) {
  const p = el(id);
  p.textContent = message;
  p.classList.toggle('error', failed);
}

function textFromValue(value) {
  const html = new DOMParser().parseFromString(String(value ?? ''), 'text/html');
  return html.body.textContent.trim();
}

async function showContact(row) {
  const dialog = el('contact-dialog');
  el('contact-name').textContent = row.name;
  el('contact-company').textContent = row.email || row.phone;
  for (const id of ['contact-notes','contact-tasks']) el(id).replaceChildren();
  status('contact-detail-status', 'Loading contact history…');
  dialog.showModal();
  try {
    const detail = await api('contacts/' + row.id);
    for (const [id, items, empty] of [
      ['contact-notes',detail.notes,'No imported notes.'], ['contact-tasks',detail.tasks,'No imported tasks.'],
    ]) {
      const list = el(id);
      for (const value of items) {
        const li = document.createElement('li');
        li.textContent = textFromValue(value.body || value.title || value.note);
        if (li.textContent) list.append(li);
      }
      if (!list.children.length) {
        const li = document.createElement('li');
        li.textContent = empty;
        list.append(li);
      }
    }
    if (detail.company) el('contact-company').textContent = [detail.company,row.email].filter(Boolean).join(' · ');
    status('contact-detail-status', detail.dnd ? 'Do not disturb is enabled for this contact.' : '');
  } catch (error) { status('contact-detail-status', error.message, true); }
}

async function contactsPage() {
  const search = el('contact-search');
  const body = el('contact-rows');
  let offset = 0;
  let generation = 0;
  let debounce;
  async function load() {
    const thisRun = ++generation;
    try {
      const found = await api('contacts?' + new URLSearchParams({ q:search.value, offset }));
      if (thisRun !== generation) return;
      el('contact-total').textContent = found.total + (found.total === 1 ? ' contact' : ' contacts');
      el('page-label').textContent = found.total ? `${found.offset + 1}–${found.offset + found.contacts.length} of ${found.total}` : 'No matching contacts';
      el('page-previous').disabled = offset <= 0;
      el('page-next').disabled = offset + found.contacts.length >= found.total;
      body.replaceChildren();
      for (const contact of found.contacts) {
        const tr = document.createElement('tr');
        const name = cell('');
        const show = document.createElement('button');
        show.type = 'button';
        show.className = 'text-button contact-name';
        show.textContent = contact.name;
        show.onclick = () => showContact(contact);
        name.append(show);
        tr.append(name,cell(contact.email || '—'),cell(contact.phone || '—'),cell(contact.tags.join(', ') || '—'));
        body.append(tr);
      }
    } catch (error) { status('import-status',error.message,true); }
  }
  search.oninput = () => { offset = 0; generation++; clearTimeout(debounce); debounce = setTimeout(load,200); };
  el('page-previous').onclick = () => { offset = Math.max(0,offset - 50); load(); };
  el('page-next').onclick = () => { offset += 50; load(); };

  async function runImport(action) {
    for (const id of ['import-file','import-archive']) el(id).disabled = true;
    status('import-status','Importing contacts…');
    try {
      const result = await action();
      offset = 0;
      search.value = '';
      await load();
      status('import-status',`Imported ${result.total} contacts. ${result.added} added and ${result.updated} updated.`);
    } catch (error) { status('import-status',error.message,true); }
    finally { for (const id of ['import-file','import-archive']) el(id).disabled = false; }
  }
  el('import-archive').onclick = () => runImport(() => api('import-archive',{}));
  const file = el('contact-file');
  el('import-file').onclick = () => file.click();
  file.onchange = () => {
    const selected = file.files[0];
    file.value = '';
    if (!selected) return;
    runImport(async () => {
      if (selected.size > 8_000_000) throw new Error('Choose a JSON file no larger than 8 MB.');
      let data;
      try { data = JSON.parse(await selected.text()); }
      catch { throw new Error('Choose a valid HighLevel contacts JSON file.'); }
      return api('import',data);
    });
  };
  await load();
}

async function calendarPage() {
  const settings = await api('settings');
  const form = el('schedule-form');
  const numbers = ['duration','interval','before','after','notice','horizon'];
  for (const name of ['title','timezone','start','end',...numbers]) form.elements[name].value = settings.schedule[name];
  form.elements.enabled.checked = settings.schedule.enabled;
  const weekdayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  for (const day of [1,2,3,4,5,6,0]) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.name = 'day';
    box.value = day;
    box.checked = settings.schedule.days.includes(day);
    label.className = 'check';
    label.append(box,weekdayNames[day]);
    el('weekdays').append(label);
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    const payload = Object.fromEntries(values);
    for (const name of numbers) payload[name] = Number(payload[name]);
    payload.days = values.getAll('day').map(Number);
    payload.enabled = form.elements.enabled.checked;
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true;
    try { await api('settings',payload); status('schedule-status','Booking settings saved.'); }
    catch (error) { status('schedule-status',error.message,true); }
    finally { submit.disabled = false; }
  };
  const connect = el('google-connect');
  connect.hidden = !settings.configured;
  if (settings.connected) connect.textContent = 'Reconnect Google Calendar';
  status('google-status', settings.demo
    ? 'Local test mode. Bookings stay in this test database.'
    : settings.connected ? 'Google Calendar is connected. Choose the calendars to use.'
      : settings.configured ? 'Connect your account to check availability and create appointments.'
        : 'Google OAuth credentials are required on the server before you can connect an account.');
  if (new URLSearchParams(location.search).get('google') === 'failed') {
    status('google-status','Google connection failed. Check your settings or reconnect.',true);
  }

  if (settings.connected) {
    try {
      const calendars = await api('google-calendars');
      const select = el('google-target');
      const conflictList = el('google-conflicts');
      for (const calendar of calendars) {
        if (calendar.writable) select.append(new Option(calendar.summary || calendar.id,calendar.id));
        const label = document.createElement('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = calendar.id;
        box.checked = settings.connection?.conflicts.includes(calendar.id) ?? false;
        label.className = 'check';
        label.append(box,calendar.summary || calendar.id);
        conflictList.append(label);
      }
      if (settings.connection?.target) select.value = settings.connection.target;
      if (select.options.length) {
        const picker = el('calendars-form');
        picker.hidden = false;
        picker.onsubmit = async (event) => {
          event.preventDefault();
          const submit = picker.querySelector('button[type=submit]');
          submit.disabled = true;
          try {
            const conflicts = [...conflictList.querySelectorAll('input:checked')].map((box) => box.value);
            await api('google-calendars',{ target:select.value, conflicts });
            status('google-status','Calendar choices saved and availability access verified.');
          } catch (error) { status('google-status',error.message,true); }
          finally { submit.disabled = false; }
        };
      } else status('google-status','Google did not return a writable calendar.',true);
    } catch (error) { status('google-status',error.message,true); }
  }

  const booked = await api('appointments');
  if (!booked.length) status('appointments-status','No appointments have been booked through this CRM yet.');
  const date = new Intl.DateTimeFormat('en-GB',{ timeZone:settings.schedule.timezone,dateStyle:'medium',timeStyle:'short' });
  for (const item of booked) {
    const tr = document.createElement('tr');
    tr.append(cell(date.format(item.starts)),cell([item.name,item.email].join(' · ')),
      cell(item.state === 'confirmed' ? 'Confirmed' : 'Pending Calendar confirmation'));
    el('booking-rows').append(tr);
  }
}

el(isCalendar ? 'calendar' : 'contacts').hidden = false;
el(isCalendar ? 'calendar-link' : 'contacts-link').setAttribute('aria-current','page');
try {
  if (isCalendar) await calendarPage();
  else await contactsPage();
} catch (error) { status(isCalendar ? 'schedule-status' : 'import-status',error.message,true); }
