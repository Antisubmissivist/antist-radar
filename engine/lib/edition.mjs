// The published edition: everything a reader can open, laid out once per
// publish as ready-made files.
//
// The news changes about five times a day, so between two publishes every
// visitor sees the same pages. Asking the database again for each of them made
// its cost grow with traffic: a crawler walking the archive used up a whole
// day's D1 quota in two hours. Now the database is read once per publish, by
// this builder, and readers only ever get files from R2.
import { currentScore, BOARDS } from './radar-digest.mjs';

/** News older than this is deleted from the database and leaves the site. */
export const RETAIN_DAYS = 30;
export const ARCHIVE_PAGE = 40;
export const LEDGER_PAGE = 10;
/**
 * Candidates per board on the homepage. Deliberately deeper than the 3 cards
 * shown: selectBoard keeps one card per story thread, so a cluster of
 * same-story reports must not eat the whole pool.
 */
export const BOARD_CANDIDATES = 30;
export const LANGUAGES = ['ja', 'en', 'zh'];
const LEDGER_STATUSES = ['hit', 'miss', 'open'];
/** Every path an edition may contain; the Worker refuses to store anything else. */
export const EDITION_PATH = /^(home|rss|c\/[a-z-]+\/\d{1,4}|ledger\/(all|hit|miss|open)\/\d{1,4}|daily\/\d{4}-\d{2}-\d{2}|search\/(ja|en|zh))\.json$/;
export const EDITION_ID = /^\d{8}T\d{6}Z$/;
export const editionId = (now) => new Date(now).toISOString().replace(/\.\d+/, '').replace(/[-:]/g, '');

const json = (v) => { try { return JSON.parse(String(v)); } catch { return null; } };

/** A database row as the event the pages and the public API show. */
export function rowToEvent(r) {
  return {
    id: String(r.id), source: String(r.source), category: String(r.category), url: String(r.url),
    publishedAt: r.published_at ? String(r.published_at) : null, fetchedAt: String(r.first_seen),
    stage: String(r.stage || 'announcement'), deadlineAt: r.deadline_at ? String(r.deadline_at) : null,
    title: json(r.title_json), summary: json(r.summary_json), audience: json(r.audience_json),
    action: json(r.action_json), unknowns: json(r.unknowns_json), evidence: String(r.evidence || ''),
    change: String(r.change || 'unchanged'), score: Number(r.score || 0), threadId: r.thread_id ? String(r.thread_id) : null,
  };
}

const at = (e) => e.publishedAt || e.fetchedAt;
const newest = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

/**
 * Scored news first, by the number shown on the card; unscored last; ties to the
 * newer one, then to the one stored first.
 */
export function orderEvents(events, now) {
  return events
    .map((e) => ({ e, rank: e.score > 0 ? currentScore(e.score, at(e), now) : -1 }))
    .sort((a, b) => b.rank - a.rank || newest(at(a.e), at(b.e)))
    .map((x) => x.e);
}

const jstDay = (iso) => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10);
function pages(files, dir, list, size, key) {
  const count = Math.max(1, Math.ceil(list.length / size));
  for (let p = 1; p <= count; p++) files.set(`${dir}/${p}.json`, { total: list.length, [key]: list.slice((p - 1) * size, p * size) });
}

/**
 * @param {{events: object[], forecasts: object[], diary: object[]}} source raw database rows
 * @returns {Map<string, unknown>} file path to content
 */
export function buildEdition({ events: rows, forecasts, diary }, now = Date.now()) {
  const files = new Map();
  const kael = new Map(diary.map((d) => [String(d.source_url), { url: String(d.diary_url), date: String(d.diary_date || '').slice(0, 10) }]));
  const cutoff = new Date(now - RETAIN_DAYS * 86400000).toISOString();
  const all = orderEvents(rows.filter((r) => r.first_seen >= cutoff).map(rowToEvent)
    .map((e) => (kael.has(e.url) ? { ...e, kael: kael.get(e.url) } : e)), now);
  const board = Object.fromEntries(BOARDS.map((b) => [b, all.filter((e) => e.category === b)]));
  const ledger = [...forecasts].sort((a, b) => newest(String(a.created_at), String(b.created_at)));

  pages(files, 'c/all', all, ARCHIVE_PAGE, 'events');
  for (const b of BOARDS) pages(files, `c/${b}`, board[b], ARCHIVE_PAGE, 'events');
  pages(files, 'ledger/all', ledger, LEDGER_PAGE, 'rows');
  for (const s of LEDGER_STATUSES) pages(files, `ledger/${s}`, ledger.filter((r) => r.status === s), LEDGER_PAGE, 'rows');

  const candidates = Object.fromEntries(BOARDS.map((b) => [b, board[b].slice(0, BOARD_CANDIDATES)]));
  const shown = new Set(Object.values(candidates).flat().map((e) => e.threadId).filter(Boolean));
  const steps = {};
  for (const e of [...all].sort((a, b) => newest(at(b), at(a)))) {
    if (shown.has(e.threadId)) (steps[e.threadId] ??= []).push({ id: e.id, source: e.source, url: e.url, at: at(e), title: e.title });
  }
  for (const [id, list] of Object.entries(steps)) if (list.length < 2) delete steps[id]; // no story line to draw
  files.set('home.json', {
    counts: Object.fromEntries(BOARDS.map((b) => [b, board[b].length])), total: all.length,
    boards: candidates, steps, forecasts: ledger.slice(0, 10),
  });

  const bySeen = [...all].sort((a, b) => newest(a.fetchedAt, b.fetchedAt));
  files.set('rss.json', { events: bySeen.slice(0, 50).map(({ id, source, url, category, publishedAt, fetchedAt, title, summary }) => ({ id, source, url, category, publishedAt, fetchedAt, title, summary })) });

  const forecastOf = (r) => ({ id: String(r.id), symbol: String(r.symbol), direction: r.direction === 'above' ? 'above' : 'below', probability: Number(r.probability), dueAt: String(r.due_at), claim: json(r.claim_json) });
  const byTime = [...all].sort((a, b) => newest(at(a), at(b)));
  for (let t = now; t >= now - RETAIN_DAYS * 86400000; t -= 86400000) {
    const day = jstDay(new Date(t).toISOString());
    const events = byTime.filter((e) => jstDay(e.fetchedAt) === day).slice(0, 400);
    files.set(`daily/${day}.json`, { events, forecasts: ledger.filter((r) => jstDay(String(r.created_at)) === day).slice(0, 20).map(forecastOf) });
  }

  // Searched in the reader's browser: what a card shows, plus its details, the
  // other titles and the original text, so a query in any language still finds the story.
  for (const l of LANGUAGES) {
    files.set(`search/${l}.json`, { events: all.map((e) => ({
      id: e.id, source: e.source, category: e.category, url: e.url, at: at(e), title: e.title?.[l] || e.title?.en || '',
      summary: e.summary?.[l] || '', action: e.action?.[l] || '',
      more: [e.audience?.[l], e.unknowns?.[l], ...LANGUAGES.filter((x) => x !== l).map((x) => e.title?.[x]), e.evidence].filter(Boolean).join(' ').toLowerCase(),
    })) });
  }
  return files;
}

/** Reads the database once, builds the edition, stores it, and only then makes it the live one. */
export async function publishEdition({ origin, token, now = Date.now(), log = () => {} }) {
  const headers = { Authorization: `Bearer ${token}` };
  async function ask(path, init = {}) {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(origin + path, { ...init, headers: { ...headers, ...init.headers }, signal: AbortSignal.timeout(30000) });
        if (!r.ok) throw new Error(`${init.method || 'GET'} ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
        return await r.json();
      } catch (e) {
        if (attempt === 3) throw e;
        await new Promise((done) => setTimeout(done, attempt * 1000));
      }
    }
  }
  const read = async (table) => {
    const rows = [];
    for (let after = 0; ;) {
      const part = await ask(`/api/edition/source?table=${table}&after=${after}`);
      rows.push(...part.rows);
      if (part.next === null) return rows;
      after = part.next;
    }
  };
  const [events, forecasts, diary] = [await read('events'), await read('forecasts'), await read('kael_used')];
  // An empty answer means something is wrong with the database, not that the world went quiet.
  if (!events.length) throw new Error('No news in the database: refusing to publish an empty edition');
  const id = editionId(now);
  const files = [...buildEdition({ events, forecasts, diary }, now)];
  let size = 0;
  for (let i = 0; i < files.length; i += 6) {
    await Promise.all(files.slice(i, i + 6).map(([path, content]) => {
      const body = JSON.stringify(content);
      size += body.length;
      return ask(`/api/edition/${id}/${path}`, { method: 'PUT', body, headers: { 'Content-Type': 'application/json' } });
    }));
  }
  const receipt = await ask(`/api/edition/${id}/commit`, { method: 'POST' });
  log({ event: 'edition-published', id, news: events.length, files: files.length, chars: size, receipt });
  return { id, files: files.length };
}
