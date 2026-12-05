# Fenn Digital CRM

The first release covers contact import and the website consultation booking page. It uses Node.js 22.16 or newer and a local SQLite database. The imported contacts and credentials are stored in the private `.data` directory.

## Local access

Run `npm start` from this folder. Open `http://localhost:4310/admin/` for Contacts and Calendar, or `http://localhost:4310/book/freedom-15-website` for the public booking route. The admin username is `admin`. By default the server generates a password in `.data/admin-password`. Use a private `.env` to set a different password.

Use **Import Fenn archive** to load the archived contact records and associated notes and tasks. Keep your private archive outside this repository. Set `CRM_HIGHLEVEL_ARCHIVE` if the archive is not the sibling directory named `Goal 11, archive`. **Import JSON** accepts another HighLevel contact export. Re-importing matches contacts by HighLevel ID. Both actions are available from Contacts.

## Connect Google Calendar

1. Configure a Google web OAuth client with Calendar API access and register the exact callback URL, `http://localhost:4310/admin/google/callback` for local use.
2. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to a private `.env` and restart the app.
3. Open **Calendar**, connect Google, and choose the calendar that receives bookings and any additional calendars that block availability. Include any Google calendar holding appointments from HighLevel.
4. Review your working hours and enable online booking. The archive supplied the event length, time zone, buffers, notice and horizon. The initial weekday hours in this app are proposed defaults.

The app checks availability before showing slots and again before creating an event. Google Calendar sends the guest invitation when a live booking succeeds. Keep the existing appointment link in service until a real booking has been verified on the connected account. For public use, host it behind HTTPS with persistent storage, set `CRM_URL` to the final origin and register that origin’s callback URL in Google Cloud. The booking route retains `freedom-15-website`.

## Test mode

Start a separate loopback-only instance with a temporary database to try booking without Google.

```sh
CRM_DEMO=1 CRM_DATA_DIR="$(mktemp -d)" CRM_PORT=4311 npm start
```

The test booking route is `http://localhost:4311/book/freedom-15-website`. Run `npm test` for the local import, availability, concurrency and retry tests.
