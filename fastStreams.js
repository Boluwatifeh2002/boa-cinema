function toMagnet(s) {
  if (!s || typeof s !== 'object' || s.url || !s.infoHash) return s;
  const h = String(s.infoHash).trim();
  if (!/^[a-f0-9]{40}$/i.test(h) && !/^[a-z2-7]{32}$/i.test(h)) return s;
  const dn = String(s.title || s.name || 'stream').split('\n')[0].slice(0, 100);
  let m = 'magnet:?xt=urn:btih:' + h + '&dn=' + encodeURIComponent(dn);
  const tr = (Array.isArray(s.sources) ? s.sources : []).map((x) => String(x).replace(/^tracker:/, '')).filter((x) => /^(udp|http|https|wss?):\/\//i.test(x)).slice(0, 8);
  (tr.length ? tr : ['udp://tracker.opentrackr.org:1337/announce', 'udp://open.tracker.cl:1337/announce', 'udp://tracker.torrent.eu.org:451/announce']).forEach((t) => { m += '&tr=' + encodeURIComponent(t); });
  return { ...s, url: m, torrent: true };   // a plain magnet string: the viewer's own torrent app opens it, nothing is fetched or stored here
}
// fastStreams.js
// Runs plugin scrapers IN PARALLEL (the old code ran them one by one), caches the downloaded
// scripts and the results, and stops waiting after a deadline so the page never hangs.
// Works on your PC and on Render (it needs server.js's require shim). Not used on Cloudflare.

const SCRAPER_TIMEOUT = Number(process.env.SCRAPER_TIMEOUT_MS) || 12000; // each scraper
const DEADLINE = Number(process.env.SEARCH_DEADLINE_MS) || 25000; // whole search
const MIN_FOUND = Number(process.env.MIN_FOUND_PROVIDERS) || 3;     // below this many working providers the search waits a bit longer
const EXTRA_MS = process.env.EXTRA_WAIT_MS ? Number(process.env.EXTRA_WAIT_MS) : 10000;
const CONCURRENCY = Number(process.env.SCRAPER_CONCURRENCY) || 24;
const REST_CONCURRENCY = Number(process.env.SCRAPER_REST_CONCURRENCY) || 16;   // the long tail runs gently so it never starves the providers that actually deliver
// providers known to deliver are asked FIRST and on their own (a crowded machine made even Vidlink time out when 48 ran together); override with PRIORITY_SCRAPERS=name,name
const PRIORITY = String(process.env.PRIORITY_SCRAPERS || 'vidlink,plavio,stravo,desiflix,movieblast,uhdmovies,4khdhub,moonvidmody,movix').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
const isPriority = (e) => { const n = String(e.name || e.id || '').toLowerCase(); return PRIORITY.some((p) => n.includes(p)); };
const TEXT_MAX = 3 * 1024 * 1024;                 // largest manifest / provider script accepted
const RESULT_KEEP = Number(process.env.RESULT_CACHE_MAX) || 80;   // finished lookups kept in memory (each holds the links + the provider report)
const MAX_LOOKUPS = Number(process.env.MAX_LOOKUPS) || 4;          // whole provider searches running at the same time
const MAX_QUEUE = Number(process.env.MAX_LOOKUP_QUEUE) || 12;      // more than this waiting: the extra callers get what is already known
const FETCH_CAP_MS = 25000;                      // a provider request that nobody aborted is cut after this
const RESULT_TTL = 10 * 60 * 1000;
const EMPTY_TTL = 30 * 1000;
const CODE_TTL = 30 * 60 * 1000;
const MANIFEST_TTL = 10 * 60 * 1000;
const PER_PROVIDER = Number(process.env.PER_PROVIDER_MAX) || 6;   // one provider can never fill the whole list
const COOL_MS = 20 * 60 * 1000;                                    // a provider that keeps erroring rests this long

// A scraper that fails later on its own must never crash the server.
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', (e && e.message) || e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', (e && e.message) || e));

const quiet = { log() {}, info() {}, debug() {}, warn() {}, error() {} };
const scraperConsole = process.env.SCRAPER_LOGS === '0' ? quiet : console;   // on by default: silent scraper failures are what we are hunting

const manifestCache = new Map();
// finished lookups: oldest dropped past RESULT_KEEP, and anything untouched for 30 minutes
function pruneResults() {
  const now = Date.now();
  for (const [k, v] of resultCache) if (now - v.t > 30 * 60 * 1000) resultCache.delete(k);
  while (resultCache.size > RESULT_KEEP) resultCache.delete(resultCache.keys().next().value);
  while (compiled.size > 600) compiled.delete(compiled.keys().next().value);
  for (const [k, v] of manifestCache) if (now - v.t > 2 * 60 * 60 * 1000) manifestCache.delete(k);
}
// the admin panel changed which providers are on: forget cached answers so the next lookup uses the new setting at once
globalThis.__fastBust = () => { resultCache.clear(); manifestCache.clear(); };
// called by the memory watch in server.js when the process gets close to the limit
globalThis.__trimCaches = () => {
  while (resultCache.size > 20) resultCache.delete(resultCache.keys().next().value);
  manifestCache.clear();
};
// at most MAX_LOOKUPS provider searches at once; a few wait their turn; beyond that callers are answered from what is already known
let lookupsNow = 0;
const lookupWait = [];
async function gate(fn, fallback) {
  if (lookupsNow >= MAX_LOOKUPS) {
    if (lookupWait.length >= MAX_QUEUE) return fallback();
    await new Promise((resolve) => lookupWait.push(resolve));     // the finishing lookup hands its slot over (lookupsNow stays the same)
  } else lookupsNow++;
  try { return await fn(); }
  finally { const nx = lookupWait.shift(); if (nx) nx(); else lookupsNow--; }
}
const compiled = new Map();
const resultCache = new Map();
const inflight = new Map();

function cached(map, key, ttl, loader) {
  const hit = map.get(key);
  if (hit && Date.now() - hit.t < ttl) return hit.p;
  const p = loader().catch((e) => {
    map.delete(key);
    throw e;
  });
  map.set(key, { t: Date.now(), p });
  return p;
}

async function fetchText(url, ms = 12000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    // manifests and provider scripts are small: never hold more than TEXT_MAX of a page in memory
    if (!r.body) return await r.text();
    const rd = r.body.getReader(), parts = [];
    let n = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      n += value.length;
      if (n > TEXT_MAX) { try { await rd.cancel(); } catch {} throw new Error('response too large'); }
      parts.push(value);
    }
    return Buffer.concat(parts).toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout after ' + ms + 'ms')), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function readRepos(env) {
  const kv = env && env.BOT_USERS;
  if (!kv) return [];
  const raw = (await kv.get('cfg:plugins')) || (await kv.get('cfg:addons'));
  if (!raw) return [];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(parsed) ? parsed : parsed.repos || parsed.addons || [];
}

function manifestUrlOf(repo) {
  if (typeof repo === 'string') return repo;
  if (!repo) return '';
  return repo.manifestUrl || repo.manifest || repo.url || repo.link || repo.href || '';
}

async function loadScrapers(env) {
  const repos = await readRepos(env);
  const out = [];
  await Promise.all(
    repos.map(async (repo) => {
      if (repo && repo.enabled === false) return;
      let mUrl = manifestUrlOf(repo);
      if (!mUrl) return;
      if (!/\.json(\?|$)/i.test(mUrl)) mUrl = mUrl.replace(/\/+$/, '') + '/manifest.json';
      try {
        const text = await cached(manifestCache, mUrl, MANIFEST_TTL, () => fetchText(mUrl));
        const manifest = JSON.parse(text);
        const base = mUrl.substring(0, mUrl.lastIndexOf('/') + 1);
        const off = new Set(((repo && repo.disabled) || []).map(String));      // providers switched off in the admin Plugins page
        for (const s of manifest.scrapers || []) {
          if (s.enabled === false) continue;
          if (off.has(String(s.id || s.name || ''))) continue;
          const url = s.url || (s.filename ? base + s.filename : '');
          if (!url) continue;
          out.push({
            repo: (repo && repo.name) || manifest.name || mUrl,
            name: s.name || s.id || url,
            id: s.id,
            url,
            types: s.supportedTypes,
          });
        }
      } catch (e) {
        console.error('[fast] manifest failed ' + mUrl + ': ' + e.message);
      }
    })
  );
  return out;
}

function getScraperFn(entry) {
  return cached(compiled, entry.url, CODE_TTL, async () => {
    const code = await fetchText(entry.url, 12000);
    const moduleObj = { exports: {} };
    const tag = '[scraper ' + (entry.name || entry.id) + ']';
    const where = (i) => String(typeof i === 'string' ? i : (i && i.url) || i).slice(0, 160);
    // every failed or non-OK request inside the scraper is logged instead of vanishing
    const loggedFetch = (input, init) =>
      globalThis.fetch(input, init && init.signal ? init : Object.assign({}, init || {}, { signal: AbortSignal.timeout(FETCH_CAP_MS) })).then(
        (r) => { if (!r.ok) console.warn(tag, 'fetch ' + r.status, where(input)); return r; },
        (e) => { console.warn(tag, 'fetch failed:', (e && e.message) || e, where(input)); throw e; }
      );
    const base = globalThis.customRequire || (() => ({}));
    const req = (m) => {
      try { return base(m); } catch (e) { console.warn(tag, "require('" + m + "') failed:", (e && e.message) || e); return {}; }
    };
    const sbx = {
      log: (...a) => scraperConsole.log(tag, ...a),
      info: (...a) => scraperConsole.log(tag, ...a),
      warn: (...a) => scraperConsole.warn(tag, ...a),
      error: (...a) => scraperConsole.warn(tag, 'error:', ...a),
      debug() {},
    };
    const fn = new Function('module', 'exports', 'require', 'moduleObj', 'fetch', 'console', code);
    fn(moduleObj, moduleObj.exports, req, moduleObj, loggedFetch, sbx);
    const exp = moduleObj.exports || {};
    const getStreams =
      exp.getStreams ||
      exp.getstreams ||
      (exp.default && (exp.default.getStreams || exp.default.getstreams));
    if (typeof getStreams !== 'function') throw new Error('no getStreams export');
    return getStreams;
  });
}

async function runScraper(entry, id, type, season, episode, timeoutMs = SCRAPER_TIMEOUT) {
  const t0 = Date.now();
  // Nuvio scrapers take getStreams(tmdbId, mediaType, season, episode): numeric TMDB id string (e.g. "44778"); season/episode only for series
  const tid = String(id).replace(/^tmdb:/i, '').trim();
  const tv = type === 'tv';
  const ctx = 'tmdb ' + tid + ' ' + type + (tv ? ' S' + season + 'E' + episode : '');
  if (!/^\d+$/.test(tid)) console.warn('[scraper ' + (entry.name || entry.id) + '] id is not a numeric TMDB id (' + tid + '), results will probably be empty');
  try {
    const getStreams = await getScraperFn(entry);
    const result = await withTimeout(
      Promise.resolve(getStreams(tid, type, tv ? (Number.isInteger(Number(season)) && Number(season) >= 0 && season !== '' && season != null ? Number(season) : 1) : null, tv ? Number(episode) || 1 : null)),
      timeoutMs
    );
    if (!Array.isArray(result)) console.warn('[scraper ' + (entry.name || entry.id) + '] returned ' + typeof result + ' instead of an array for ' + ctx);
    const list = Array.isArray(result) ? result : [];
    if (!list.length) console.warn('[scraper ' + (entry.name || entry.id) + '] returned [] for ' + ctx + ' (see its fetch/require lines above for the cause)');
    return {
      ok: true,
      ms: Date.now() - t0,
      // infoHash-only torrent objects become plain magnet links here: this server never builds, fetches or caches torrent data
      streams: list.map(toMagnet).filter((s) => s && (s.url || !(s.infoHash || s.fileIdx !== undefined))).map((s) => ({ ...s, provider: entry.name || s.provider })),
    };
  } catch (e) {
    console.warn('[scraper ' + (entry.name || entry.id) + '] failed for ' + ctx + ': ' + ((e && e.message) || e));
    return { ok: false, ms: Date.now() - t0, streams: [], error: String((e && e.message) || e) };
  }
}

async function pool(items, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function supports(entry, type) {
  if (!Array.isArray(entry.types) || entry.types.length === 0) return true;
  const wanted = type === 'tv' ? ['tv', 'series'] : ['movie'];
  return entry.types.some((t) => wanted.includes(String(t).toLowerCase()));
}

function onlyList(env) {
  return String((env && env.ONLY_SCRAPERS) || process.env.ONLY_SCRAPERS || '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// What each provider has done lately. With hundreds of providers only the first few used to finish before the deadline,
// so the same ones showed up on every refresh. Now the run order is rotated, providers that keep failing rest for a while,
// and a Refresh continues with the providers that have not been asked yet for this title.
const stats = new Map();
// one provider = one script. Several repos can list scrapers with the SAME name (e.g. more than one Plavio / Vidlink); keying by name alone skipped all but the first of them
function pk(e) { return String(e.name || e.id) + '|' + String(e.url || e.id || ''); }
function statOf(n) {
  let s = stats.get(n);
  if (!s) { s = { ok: 0, empty: 0, fail: 0, streak: 0, last: 0 }; stats.set(n, s); }
  return s;
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function order(list, skip) {
  const now = Date.now(), good = [], fresh = [], meh = [];
  for (const e of list) {
    const n = pk(e);
    if (skip && skip.has(n)) continue;
    const s = stats.get(n);
    if (!s) { fresh.push(e); continue; }
    if (s.streak >= 3 && now - s.last < COOL_MS) continue;
    (s.ok > 0 ? good : meh).push(e);
  }
  shuffle(good); shuffle(fresh); shuffle(meh);
  const out = [];
  let g = 0, f = 0, m = 0;
  while (g < good.length || f < fresh.length || m < meh.length) {
    for (let k = 0; k < 2 && g < good.length; k++) out.push(good[g++]);
    for (let k = 0; k < 2 && f < fresh.length; k++) out.push(fresh[f++]);
    if (m < meh.length) out.push(meh[m++]);
  }
  return out;
}

async function search(env, id, type, season, episode, only, key, more) {
  const every = await loadScrapers(env);
  let list = every.filter((e) => supports(e, type));
  const supAll = list.length;                 // how many providers CAN serve this type (before any ONLY_SCRAPERS limit)
  if (only.length) {
    list = list.filter((e) => only.some((o) => String(e.name || e.id).toLowerCase().includes(o)));
  }
  const prev = more ? resultCache.get(key) : null;
  const tried = prev && prev.tried ? prev.tried : new Set();
  let ord = order(list, more ? tried : null);
  if (more && !ord.length) { tried.clear(); ord = order(list, null); }      // everything has been asked: start the rotation again
  const all = prev ? prev.list : [];
  const seen = new Set(all.map((s) => s.url));
  let done = 0;
  const entry = prev || { t: Date.now(), list: all };
  entry.tried = tried;
  entry.all = every.length; entry.sup = supAll;
  const rep = entry.rep || (entry.rep = new Map());      // what each provider did for this title (admin provider report)
  resultCache.set(key, entry);
  pruneResults();

  const work = async (e) => {
    const n = pk(e);
    if (tried.has(n)) return;                    // another run of this title (still going after its deadline) already asked this provider
    tried.add(n);
    // a provider that has never given a link here fails fast (9s); one that has worked before keeps the full time
    const r = await runScraper(e, id, type, season, episode, statOf(n).ok > 0 ? SCRAPER_TIMEOUT : Math.min(SCRAPER_TIMEOUT, 9000));
    done++;
    rep.set(n, { nm: String(e.name || e.id), st: !r.ok ? 'fail' : r.streams.length ? 'ok' : 'empty', n: r.streams.length, ms: r.ms || 0, err: r.ok ? '' : String(r.error || '').slice(0, 90) });
    const s = statOf(n);
    s.last = Date.now();
    if (!r.ok) { s.fail++; if (s.ok === 0) s.streak++; }       // a provider that has delivered before never rests because of one slow or failed run
    else if (r.streams.length) { s.ok++; s.streak = 0; }
    else { s.empty++; s.streak = 0; }
    if (r.ok && r.streams.length) {
      const add = [];
      for (const x of r.streams) {
        if (add.length >= PER_PROVIDER) break;
        if (x.url && seen.has(x.url)) continue;
        if (x.url) seen.add(x.url);
        add.push(x);
      }
      all.push(...add);
      const rr = rep.get(n); if (rr) rr.nw = add.length;     // new distinct links this provider added (the rest were links another provider already gave)
      console.log('[fast] ' + e.name + ': ' + add.length + ' streams in ' + r.ms + 'ms');
    }
  };
  const pri = ord.filter(isPriority), tail = ord.filter((e) => !isPriority(e));
  const finished = (async () => { await pool(pri, CONCURRENCY, work); await pool(tail, REST_CONCURRENCY, work); })().then(() => { entry.t = Date.now(); });

  await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, DEADLINE))]);
  // thin result (fewer than MIN_FOUND providers gave links): the rotation keeps running, so wait a little longer for it instead of returning a one-server list
  const foundN = () => { let c = 0; for (const v of rep.values()) if (v.st === 'ok') c++; return c; };
  if (foundN() < MIN_FOUND && EXTRA_MS > 0) {
    const until = Date.now() + EXTRA_MS;
    // second wave: providers that were left out (resting after earlier errors, or not reached) are asked now. A provider that failed while the server was waking up must not stay benched for a thin title.
    const left = list.filter((e) => !tried.has(pk(e)));
    if (left.length) {
      const wave = pool(shuffle(left.slice()), CONCURRENCY, async (e) => {
        if (Date.now() > until) return;
        const n = pk(e);
        if (tried.has(n)) return;
        tried.add(n);
        const r = await runScraper(e, id, type, season, episode, Math.min(SCRAPER_TIMEOUT, Math.max(2000, until - Date.now())));
        done++;
        rep.set(n, { nm: String(e.name || e.id), st: !r.ok ? 'fail' : r.streams.length ? 'ok' : 'empty', n: r.streams.length, ms: r.ms || 0, err: r.ok ? '' : String(r.error || '').slice(0, 90) });
        const st = statOf(n); st.last = Date.now();
        if (!r.ok) { st.fail++; st.streak++; } else if (r.streams.length) { st.ok++; st.streak = 0; } else { st.empty++; st.streak = 0; }
        if (r.ok && r.streams.length) {
          let c = 0;
          for (const x of r.streams) { if (c >= PER_PROVIDER) break; if (x.url && seen.has(x.url)) continue; if (x.url) seen.add(x.url); all.push(x); c++; }
          const rr = rep.get(n); if (rr) rr.nw = c;
        }
      });
      await Promise.race([wave, new Promise((r) => setTimeout(r, Math.max(0, until - Date.now())))]);
    }
    while (foundN() < MIN_FOUND && Date.now() < until && done < ord.length) await new Promise((r) => setTimeout(r, 400));
  }
  console.log('[fast] ' + type + ' ' + id + (more ? ' (more)' : '') + ': ' + all.length + ' streams, ' + done + '/' + ord.length + ' scrapers finished');
  return all;
}

export async function fastStreams(env, tmdbId, mediaType, season = 1, episode = 1, opts) {
  const type = mediaType === 'series' ? 'tv' : mediaType || 'movie';
  const only = onlyList(env);
  const key = [type, tmdbId, season, episode, only.join(',')].join('|');

  const more = !!(opts && opts.fresh);          // a Refresh: carry on with the providers not asked yet, keep what was already found
  const hit = resultCache.get(key);
  if (!more && hit && Date.now() - hit.t < (hit.list.length ? RESULT_TTL : EMPTY_TTL)) return hit.list.slice();

  const ik = more ? key + '|more' : key;
  if (inflight.has(ik)) return (await inflight.get(ik)).slice();
  const p = gate(() => search(env, tmdbId, type, season, episode, only, key, more && !!hit), () => (hit ? hit.list.slice() : [])).finally(() => inflight.delete(ik));
  inflight.set(ik, p);
  return (await p).slice();
}

// admin provider report: every provider asked for this title and what it did (kept in memory with the result, nothing is stored)
export async function reportFor(env, tmdbId, mediaType, season = 1, episode = 1) {
  const type = mediaType === 'series' ? 'tv' : mediaType || 'movie';
  const key = [type, tmdbId, season, episode, onlyList(env).join(',')].join('|');
  const e = resultCache.get(key);
  if (!e || !e.rep) return { have: false };
  const now = Date.now();
  let resting = 0;
  for (const s of stats.values()) if (s.streak >= 3 && now - s.last < COOL_MS) resting++;
  const rows = [...e.rep.entries()].map(([key, v]) => ({ ...v, name: String(v.nm || key).slice(0, 40) }));
  const rank = { ok: 0, fail: 1, empty: 2 };
  rows.sort((a, b) => rank[a.st] - rank[b.st] || b.n - a.n || a.ms - b.ms);
  return { have: true, age: Math.round((now - e.t) / 1000), all: e.all || 0, sup: e.sup || 0, tried: e.tried ? e.tried.size : rows.length, found: rows.filter((r) => r.st === 'ok').length, resting, rows: rows.slice(0, 400) };
}
globalThis.__providerReport = reportFor;

// ---- helpers for the provider tester page ----
export async function listProviders(env) {
  const all = await loadScrapers(env);
  return all.map(({ repo, name, id, types }) => ({ repo, name, id, types }));
}

export async function testProvider(env, name, id, type, season, episode) {
  const all = await loadScrapers(env);
  const wanted = String(name || '').toLowerCase();
  const entry =
    all.find((e) => String(e.name || e.id).toLowerCase() === wanted) ||
    all.find((e) => String(e.name || e.id).toLowerCase().includes(wanted));
  if (!entry) return { name, ok: false, count: 0, ms: 0, error: 'provider not found' };
  compiled.delete(entry.url); // always test a fresh copy
  const r = await runScraper(entry, id, type === 'tv' ? 'tv' : 'movie', season, episode, 20000);
  return {
    name: entry.name,
    ok: r.ok && r.streams.length > 0,
    count: r.streams.length,
    ms: r.ms,
    error: r.ok && r.streams.length === 0 ? 'ran fine but found no streams for this title' : r.error,
    sample: r.streams.slice(0, 3).map((s) => ({
      title: String(s.title || s.name || '').slice(0, 100),
      quality: s.quality || '',
      url: s.url ? String(s.url).slice(0, 100) : '',
    })),
  };
}
