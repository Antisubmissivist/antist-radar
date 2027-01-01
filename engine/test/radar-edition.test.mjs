import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildEdition, editionId, EDITION_ID, EDITION_PATH, publishEdition, RETAIN_DAYS } from '../lib/edition.mjs';
import { BOARDS } from '../lib/radar-digest.mjs';

const now = Date.parse('2027-01-01T03:00:00Z');
const ago = (days) => new Date(now - days * 86400000).toISOString();
const three = (t) => JSON.stringify({ ja: `${t} ja`, en: `${t} en`, zh: `${t} zh` });
const row = (i, more = {}) => ({
  id: `e${i}`, source: 'BBC', category: BOARDS[i % 3], url: `https://example.com/${i}`, published_at: ago(i % 29), first_seen: ago(i % 29),
  title_json: three(`title ${i}`), summary_json: three('s'), audience_json: three('a'), action_json: three('act'), unknowns_json: three('u'),
  evidence: 'Original Text', score: i % 7 ? 30 + (i % 60) : 0, thread_id: null, ...more,
});
const forecast = (i) => ({ id: `f${i}`, created_at: ago(i), due_at: ago(-5), symbol: 'X', direction: 'above', probability: 0.6, status: ['open', 'hit', 'miss'][i % 3], claim_json: three('c'), rationale_json: three('r') });
const source = (events) => ({ events, forecasts: Array.from({ length: 25 }, (_, i) => forecast(i)), diary: [{ source_url: 'https://example.com/5', diary_url: 'https://kaelblog.com/x', diary_date: '2026-12-31' }] });
const allPages = (files, dir, key) => { const out = []; for (let p = 1; files.has(`${dir}/${p}.json`); p++) out.push(...files.get(`${dir}/${p}.json`)[key]); return out; };

test('every item is on exactly one page, best first', () => {
  const files = buildEdition(source(Array.from({ length: 205 }, (_, i) => row(i))), now);
  const all = allPages(files, 'c/all', 'events');
  assert.equal(all.length, 205);
  assert.equal(new Set(all.map((e) => e.id)).size, 205);
  const unscored = all.findIndex((e) => e.score === 0);
  assert.ok(unscored > 0 && all.slice(unscored).every((e) => e.score === 0), 'unscored news comes last');
  for (const b of BOARDS) assert.deepEqual(allPages(files, `c/${b}`, 'events').map((e) => e.id), all.filter((e) => e.category === b).map((e) => e.id));
  assert.ok(files.has('c/christianity/1.json'), 'an empty board still has a first page');
  assert.equal(allPages(files, 'ledger/all', 'rows').length, 25);
  assert.equal(all.find((e) => e.id === 'e5').kael.date, '2026-12-31');
});

test('news older than the retention window is gone from every page', () => {
  const files = buildEdition(source([row(1), row(2, { first_seen: ago(RETAIN_DAYS + 1) })]), now);
  assert.equal(files.get('home.json').total, 1);
  assert.ok(![...files.values()].some((f) => JSON.stringify(f).includes('"e2"')));
});

test('a story line lists its steps from oldest to newest, and single reports get none', () => {
  const files = buildEdition(source([row(1, { thread_id: 't', published_at: ago(1) }), row(4, { thread_id: 't', published_at: ago(3) }), row(7, { thread_id: 'alone' })]), now);
  const { steps } = files.get('home.json');
  assert.deepEqual(steps.t.map((s) => s.id), ['e4', 'e1']);
  assert.equal(steps.alone, undefined);
});

test('the Worker accepts every path the builder makes, and nothing else', () => {
  for (const path of buildEdition(source([row(1)]), now).keys()) assert.match(path, EDITION_PATH);
  for (const bad of ['../state/decision-state.json', 'c/all/1.json/x', 'home.html', 'c/../1.json']) assert.doesNotMatch(bad, EDITION_PATH);
  assert.match(editionId(now), EDITION_ID);
});

async function fakeSite(events, failOn) {
  const seen = [];
  const server = createServer((q, r) => {
    seen.push(`${q.method} ${q.url}`);
    const bad = failOn && q.url.endsWith(failOn);
    r.writeHead(bad ? 500 : 200, { 'content-type': 'application/json' });
    r.end(JSON.stringify(q.url.includes('/source') ? { rows: q.url.includes('events') ? events : [], next: null } : { ok: !bad }));
    q.resume();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { seen, origin: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

test('an edition goes live last, and never when a file is missing or there is no news', async () => {
  const good = await fakeSite([row(1)]);
  await publishEdition({ origin: good.origin, token: 't', now });
  assert.match(good.seen.at(-1), /^POST .*\/commit$/);
  good.close();
  for (const site of [await fakeSite([row(1)], 'home.json'), await fakeSite([])]) {
    await assert.rejects(publishEdition({ origin: site.origin, token: 't', now }));
    assert.ok(!site.seen.some((x) => x.endsWith('/commit')));
    site.close();
  }
});

// The guard for the whole design: a page that queries D1 makes its cost grow
// with traffic again, and a single crawler can then take the database down.
test('no page or public API a visitor can open reads the database', async () => {
  const code = await readFile(new URL('../../site/src/index.tsx', import.meta.url), 'utf8');
  const routes = code.split(/^(?=app\.(?:get|post|put|use|onError)\()/m).filter((r) => r.startsWith('app.get('));
  const name = (r) => /^app\.get\('([^']+)'/.exec(r)[1];
  const open = routes.filter((r) => !r.includes('RADAR_INGEST_TOKEN') && !r.includes('publisher(c)') && !name(r).startsWith('/api/subscribe/'));
  for (const must of ['/:locale', '/:locale/c/:category', '/:locale/ledger', '/:locale/rss.xml', '/api/events', '/api/ledger', '/api/daily', '/api/search/:file']) assert.ok(open.some((r) => name(r) === must), must);
  for (const r of open) assert.doesNotMatch(r, /\.DB\b/, name(r));
  const helper = (n) => code.slice(code.indexOf(`function ${n}(`), code.indexOf('\n}', code.indexOf(`function ${n}(`)));
  for (const n of ['editionFile', 'editionHome', 'boardCandidates', 'withEdgeCache']) assert.doesNotMatch(helper(n), /\.DB\b/, n);
});

test('everything that changes stored news also renews the pages', async () => {
  for (const f of ['radar', 'backfill-reviews', 'category-backfill', 'score-backfill']) {
    assert.match(await readFile(new URL(`../scripts/${f}.mjs`, import.meta.url), 'utf8'), /await publishEdition\(/, f);
  }
});

test('an ingest writes the database before R2, so no story can exist only in R2', async () => {
  const code = await readFile(new URL('../../site/src/index.tsx', import.meta.url), 'utf8');
  const ingest = code.slice(code.indexOf("app.post('/api/ingest'"), code.indexOf("app.get('/subscribe'"));
  const saved = ingest.indexOf('DB.batch(evStmts)');
  assert.ok(saved > 0 && ingest.indexOf('ARCHIVE.put(') > saved);
});
