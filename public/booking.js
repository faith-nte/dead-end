const el = (name) => document.getElementById(name);
const calendar = { config:null, date:null, selection:null, attempt:null, request:null };
const dates = el('dates');
const slots = el('slots');
const form = el('booking-form');
const dateFormat = new Intl.DateTimeFormat('en-GB',{ timeZone:'UTC', month:'long', year:'numeric' });
const weekday = new Intl.DateTimeFormat('en-GB',{ timeZone:'UTC', weekday:'short' });
const fullDate = new Intl.DateTimeFormat('en-GB',{ timeZone:'UTC', weekday:'long', day:'numeric', month:'long', year:'numeric' });
const dateValue = (day) => new Date(day + 'T12:00:00Z');
const timeLabel = (iso) => new Intl.DateTimeFormat('en-GB',{ timeZone:calendar.config.timeZone, hour:'2-digit', minute:'2-digit' }).format(new Date(iso));
const selectionLabel = () => `${fullDate.format(dateValue(calendar.date))} · ${timeLabel(calendar.selection.start)} (${calendar.config.timeZone.replaceAll('_',' ')})`;

async function receive(url, settings) {
  const response = await fetch(url, settings);
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status:response.status });
  return data;
}

function scrollState() {
  el('previous').disabled = dates.scrollLeft <= 2;
  el('next').disabled = dates.scrollLeft + dates.clientWidth >= dates.scrollWidth - 2;
  const first = [...dates.children].find((button) => button.offsetLeft + button.offsetWidth > dates.scrollLeft + 3);
  if (first) el('month').textContent = dateFormat.format(dateValue(first.dataset.date));
}

async function pickDate(day) {
  calendar.request?.abort();
  const request = new AbortController();
  calendar.request = request;
  calendar.date = day;
  calendar.selection = null;
  calendar.attempt = null;
  for (const button of dates.children) button.setAttribute('aria-pressed', String(button.dataset.date === day));
  el('time-heading').textContent = fullDate.format(dateValue(day));
  slots.replaceChildren();
  el('picker-status').textContent = 'Checking availability…';
  try {
    const times = await receive('/api/availability?date=' + encodeURIComponent(day), { signal:request.signal });
    if (calendar.request !== request) return;
    el('picker-status').textContent = times.length ? '' : 'No times available. Choose another date.';
    for (const time of times) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'outline time';
      button.textContent = timeLabel(time.start);
      button.onclick = () => {
        calendar.selection = time;
        el('selected').textContent = selectionLabel();
        el('picker').hidden = true;
        el('details').hidden = false;
        el('booking-error').textContent = '';
        el('details-heading').focus();
      };
      slots.append(button);
    }
  } catch (error) {
    if (error.name !== 'AbortError' && calendar.request === request) el('picker-status').textContent = error.message;
  }
}

function backToPicker() {
  el('details').hidden = true;
  el('picker').hidden = false;
  const button = [...dates.children].find((item) => item.dataset.date === calendar.date);
  button?.focus();
}

el('back').onclick = backToPicker;
dates.addEventListener('scroll', scrollState, { passive:true });
window.addEventListener('resize', scrollState);
for (const [id,direction] of [['previous',-1], ['next',1]]) {
  el(id).onclick = () => dates.scrollBy({ left:direction * Math.max(168, dates.clientWidth - 66),
    behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!calendar.selection) return;
  const button = form.querySelector('button[type="submit"]');
  const payload = { ...Object.fromEntries(new FormData(form)), start:calendar.selection.start };
  const fingerprint = JSON.stringify(payload);
  if (calendar.attempt?.fingerprint !== fingerprint) calendar.attempt = { id:crypto.randomUUID(), fingerprint };
  button.disabled = true;
  button.textContent = 'Confirming…';
  el('booking-error').textContent = '';
  try {
    const result = await receive('/api/bookings', { method:'POST', headers:{ 'Content-Type':'application/json' },
      body:JSON.stringify({ ...payload, id:calendar.attempt.id }) });
    el('details').hidden = true;
    el('confirmation').hidden = false;
    el('confirmation-time').textContent = selectionLabel();
    el('confirmation-note').textContent = result.demo ? 'This was a local test appointment.' : 'Look out for the Google Calendar invitation in your email.';
    el('confirmation-heading').focus();
  } catch (error) {
    if (error.status === 409) {
      backToPicker();
      await pickDate(calendar.date);
      el('picker-status').textContent = error.message;
    } else {
      el('booking-error').textContent = error.message;
    }
  } finally {
    button.disabled = false;
    button.textContent = 'Confirm appointment';
  }
});

try {
  calendar.config = await receive('/api/booking');
  const info = calendar.config;
  el('event-title').textContent = info.title;
  el('duration').textContent = info.duration + ' minutes';
  el('timezone').textContent = 'Times shown in ' + info.timeZone.replaceAll('_',' ');
  if (!info.ready) {
    el('picker-status').textContent = 'Online booking is currently unavailable.';
  } else {
    el('controls').hidden = false;
    for (const day of info.days) {
      const when = dateValue(day.date);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'date-option';
      button.dataset.date = day.date;
      button.disabled = !day.working;
      button.setAttribute('aria-label', fullDate.format(when));
      button.setAttribute('aria-pressed','false');
      const label = document.createElement('span');
      label.textContent = weekday.format(when);
      const number = document.createElement('strong');
      number.textContent = when.getUTCDate();
      button.append(label, number);
      button.onclick = () => pickDate(day.date);
      dates.append(button);
    }
    scrollState();
    const first = info.days.find((day) => day.working);
    if (first) await pickDate(first.date);
    else el('picker-status').textContent = 'No working dates are currently available.';
  }
} catch (error) {
  el('picker-status').textContent = error.message;
}
