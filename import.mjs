import { openStore, importArchive } from './store.mjs';
process.umask(0o077);
const db = openStore();
try { console.log(importArchive(db)); }
finally { db.close(); }
