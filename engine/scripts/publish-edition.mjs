// Rebuild the public pages from the database, without a new sweep. Needed after
// the scores, boards or reviews of stored news were changed by a backfill.
import '../apis/utils/env.mjs';
import { publishEdition } from '../lib/edition.mjs';

if (!process.env.RADAR_INGEST_TOKEN) throw new Error('Missing ingestion credential');
await publishEdition({
  origin: process.env.RADAR_URL || 'https://radar.antist.ai', token: process.env.RADAR_INGEST_TOKEN,
  log: (x) => console.log(JSON.stringify(x)),
});
