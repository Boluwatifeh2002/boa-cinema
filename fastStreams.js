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
const CHECK_SCRAPER_MS = Number(process.env.CHECK_SCRAPER_MS) || 25000; // the same, but only in 'Check all providers' (the free server is slow, so it gets more time)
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
const FIRST_MAX = Number(process.env.FIRST_WAVE_MAX) || 20;        // first wave: the known-good providers, at most this many
const EXPLORE = process.env.EXPLORE_COUNT ? Number(process.env.EXPLORE_COUNT) : 4;   // untried providers added to every first wave so a new provider can earn its place
// a link a viewer can actually play: not a magnet / torrent (the app has no torrent player, so those links are dropped before anyone sees them)
const isTor = (s) => !s || typeof s !== 'object' || /^magnet:/i.test(String(s.url || '')) || !!s.torrent || !!s.infoHash;
const playable = (s) => !!(s && s.url) && !isTor(s);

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
  if (!s) { s = { ok: 0, empty: 0, fail: 0, streak: 0, last: 0, n: 0, tor: 0, to: 0, ms: 0, msN: 0, alive: 0, deadL: 0, lastOk: 0, since: Date.now() }; stats.set(n, s); }
  return s;
}
// one answer from a provider, written into its record. play = how many playable links it gave. hard: a failure always counts toward resting (second wave)
function tally(e, r, hard) {
  const s = statOf(pk(e));
  const play = r.ok ? r.streams.filter(playable).length : 0;
  s.n++; s.last = Date.now();
  if (r.ms) { s.ms += r.ms; s.msN++; }
  if (!r.ok) { s.fail++; s.err = String(r.error || '').slice(0, 90); if (/timeout|timed out|abort/i.test(String(r.error || ''))) s.to++; if (hard || s.ok === 0) s.streak++; }   // a provider that has delivered before never rests because of one slow or failed run
  else if (play) { s.ok++; s.streak = 0; s.lastOk = s.last; }
  else { s.empty++; if (r.streams.length) s.tor++; s.streak = 0; }
  psMark();
  return play;
}
function repRow(e, r, play) {
  return { nm: String(e.name || e.id), st: !r.ok ? 'fail' : play ? 'ok' : 'empty', n: r.streams.length, ms: r.ms || 0, err: r.ok ? (r.streams.length && !play ? 'only torrent links, the app cannot play these' : '') : String(r.error || '').slice(0, 90) };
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
    const play = tally(e, r, false);
    rep.set(n, repRow(e, r, play));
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
  // First wave = the priority providers + the ones that have delivered before (best rate first) + a few untried ones.
  // The long tail is asked only when too few providers gave a playable link (or on Refresh). Asking 100+ providers every time starved the machine, so even good providers timed out.
  const goodN = () => { const t = new Set(); for (const v of rep.values()) if (v.st === 'ok') t.add(String(v.nm).toLowerCase()); return t.size; };
  let wave1, rest;
  if (more) { wave1 = ord.filter(isPriority); rest = ord.filter((e) => !isPriority(e)); }
  else {
    const rate = (e) => { const t = stats.get(pk(e)); return t ? t.ok / Math.max(1, t.n) : 0; };
    const pri = ord.filter(isPriority);
    const proven = ord.filter((e) => !isPriority(e) && (stats.get(pk(e)) || {}).ok > 0).sort((a, b) => rate(b) - rate(a)).slice(0, Math.max(0, FIRST_MAX - pri.length));
    const taken = new Set([...pri, ...proven]);
    const others = ord.filter((e) => !taken.has(e));
    wave1 = [...pri, ...proven, ...others.slice(0, EXPLORE)]; rest = others.slice(EXPLORE);
  }
  const finished = (async () => { await pool(wave1, CONCURRENCY, work); if (more || goodN() < MIN_FOUND) await pool(rest, REST_CONCURRENCY, work); })().then(() => { entry.t = Date.now(); });

  await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, DEADLINE))]);
  // thin result (fewer than MIN_FOUND providers gave links): the rotation keeps running, so wait a little longer for it instead of returning a one-server list
  const foundN = goodN;       // providers (by name) that gave a playable link: four scripts of one provider count once, a torrent-only answer does not count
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
        const play2 = tally(e, r, true);
        rep.set(n, repRow(e, r, play2));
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
  psEnv = env || psEnv; await psRestore(env);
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

// ---- provider health scoreboard (admin) ----
// Counted from every real search plus the "Check all providers" run. Kept in memory: it starts again after a restart or deploy.
// Status: new = fewer than 3 asks; dead = no playable link in 3+ asks (or answers whose links never open); weak = rarely delivers or mostly times out; active = the rest.
// why a provider gave nothing: only torrent links / nothing found / timeouts / errors
function whyOf(a) {
  if (a.ok > 0) return '';
  if (a.fail === 0 && a.tor > 0 && a.tor * 2 >= a.empty) return 'only torrent links';
  if (a.fail <= a.empty) return 'nothing found';
  return a.to >= a.fail * 0.6 ? 'timeouts' : 'errors';
}
function statusOf(a) {
  if (a.n < 3) return 'new';
  const m = a.n - a.to;                                  // asks that actually got an answer (a timeout says nothing about the provider, only that it was slow)
  if (m < 2) return a.to > 0 ? 'slow' : 'new';           // mostly timeouts: not enough answers to judge it
  if (a.ok === 0) return 'dead';
  if (a.ok > 0 && a.deadL >= 3 && a.alive === 0) return 'dead';
  if (a.ok / m < 0.2) return 'weak';
  return 'active';
}
export function statsView() {
  const by = new Map();
  for (const [k, s] of stats) {
    const nm = k.split('|')[0], key = nm.toLowerCase();
    let a = by.get(key);
    if (!a) { a = { name: nm, n: 0, ok: 0, empty: 0, tor: 0, fail: 0, to: 0, ms: 0, msN: 0, alive: 0, deadL: 0, last: 0, lastOk: 0, since: s.since || Date.now() }; by.set(key, a); }
    for (const f of ['n', 'ok', 'empty', 'tor', 'fail', 'to', 'ms', 'msN', 'alive', 'deadL']) a[f] += s[f] || 0;
    if ((s.last || 0) >= a.last && s.err) a.err = s.err;
    a.last = Math.max(a.last, s.last || 0); a.lastOk = Math.max(a.lastOk, s.lastOk || 0); a.since = Math.min(a.since, s.since || a.since);
  }
  const rows = [...by.values()].map((a) => ({ name: a.name, n: a.n, ok: a.ok, empty: a.empty, tor: a.tor, fail: a.fail, to: a.to, avgMs: a.msN ? Math.round(a.ms / a.msN) : 0, alive: a.alive, deadL: a.deadL, last: a.last, lastOk: a.lastOk, why: whyOf(a), err: a.err || '', status: statusOf(a) }));
  const since = [...stats.values()].reduce((m, s) => (m && m < s.since ? m : s.since), 0);
  return { rows, since, up: Math.round(process.uptime()) };
}
globalThis.__providerStats = statsView;

// ---- saved copy of the scoreboard + check progress ----
// Render's free plan restarts after ~15 minutes idle and on every deploy, which wiped the numbers. A snapshot is kept in the settings store
// (Cloudflare KV, shared with the Worker) under one key. Writes are rare on purpose: at most one every PS_SAVE_MS and PS_SAVE_MAX per day.
const PS_KEY = 'cfg:provstats';
const PS_SAVE_MS = Number(process.env.PS_SAVE_MS) || 15 * 60 * 1000;
const PS_SAVE_MAX = Number(process.env.PS_SAVE_MAX) || 40;
let psEnv = null, psLoaded = false, psOk = false, psDirty = false, psLast = 0, psDay = '', psCount = 0, psBusy = false;
function psMark() { psDirty = true; if (Date.now() - psLast >= PS_SAVE_MS) psSave(false); }
async function psRestore(env) {
  if (psLoaded) return;
  psEnv = env || psEnv;
  if (!psEnv || !psEnv.BOT_USERS) return;
  psLoaded = true;
  try {
    const NONE = {};
    const raw = await Promise.race([psEnv.BOT_USERS.get(PS_KEY), new Promise((r) => setTimeout(() => r(NONE), 3000))]);
    if (raw === NONE) { psLoaded = false; return; }          // the store did not answer: ask again next time and do NOT save over a copy we could not read
    psOk = true; psLast = Date.now();
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!o || o.v !== 1) return;
    for (const [k, v] of Object.entries(o.stats || {})) if (!stats.has(k) && v && typeof v === 'object') stats.set(k, v);
    const fresh = Date.now() - CHECK_FRESH_MS;
    for (const [k, t] of Object.entries(o.checked || {})) if (!checked.has(k) && Number(t) > fresh) checked.set(k, Number(t));
  } catch { /* a copy we could not read or parse: carry on; saving is allowed only when the read itself worked */ if (!psOk) psLoaded = false; }
}
async function psSave(force) {
  if (!psEnv || !psEnv.BOT_USERS || !psOk || !psDirty || psBusy) return;
  const day = new Date().toISOString().slice(0, 10);
  if (day !== psDay) { psDay = day; psCount = 0; }
  if (psCount >= PS_SAVE_MAX) return;
  psBusy = true; psLast = Date.now(); psDirty = false; psCount++;
  try {
    const fresh = Date.now() - CHECK_FRESH_MS, ck = {};
    for (const [k, t] of checked) if (t > fresh) ck[k] = t;
    await psEnv.BOT_USERS.put(PS_KEY, JSON.stringify({ v: 1, at: Date.now(), stats: Object.fromEntries(stats), checked: ck }));
  } catch { psDirty = true; } finally { psBusy = false; }
}
globalThis.__providerStatsLoad = (env) => psRestore(env);

// "Check all providers": asks every enabled provider about two well-known titles (two films, one series), a few at a time and only while no viewer is searching,
// then opens the first playable link it gave with a 1 KB request. Results land in the same scoreboard. Nothing is stored.
const CHECK_CONC = Number(process.env.CHECK_CONCURRENCY) || 3;
const CHECK_MAX_MS = 60 * 60 * 1000;
const checked = new Map();                         // 'provider|title' -> when it was checked: a stopped or interrupted run continues, it does not start again
const CHECK_FRESH_MS = 3 * 3600 * 1000;
const job = { running: false, stop: false, total: 0, done: 0, started: 0, ended: 0, err: '' };
function publicUrl(u) {
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return false;
    if (process.env.PROBE_ALLOW_LOCAL === '1') return true;      // tests only
    const h = x.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h === '[::1]' || h === '0.0.0.0') return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    return true;
  } catch { return false; }
}
async function probeLink(x) {
  if (!x || !publicUrl(x.url)) return false;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const hd = {};
    if (x.headers && typeof x.headers === 'object') for (const k of Object.keys(x.headers)) if (typeof x.headers[k] === 'string' && !/^(cookie|authorization|host)$/i.test(k)) hd[k] = x.headers[k];
    hd.Range = 'bytes=0-1023';
    const r = await fetch(x.url, { headers: hd, signal: ctl.signal, redirect: 'follow' });
    let ok = r.status === 200 || r.status === 206;
    if (ok && /text\/html/i.test(String(r.headers.get('content-type') || ''))) ok = false;
    try { r.body && r.body.cancel(); } catch {}
    return ok;
  } catch { return false; } finally { clearTimeout(timer); }
}
export function checkStatus() { return { running: job.running, total: job.total, done: job.done, started: job.started, ended: job.ended, err: job.err }; }
export function checkStop() { job.stop = true; return checkStatus(); }
export async function checkStart(env, restart) {
  if (job.running) return checkStatus();
  psEnv = env || psEnv; await psRestore(env);
  const titles = String(process.env.CHECK_TITLES || 'movie:550,tv:1399,movie:603').split(',').map((t) => /^(movie|tv):(\d{1,9})$/.exec(t.trim())).filter(Boolean).map((m) => ({ type: m[1], id: m[2] }));
  const every = await loadScrapers(env);
  const items = [];
  for (const e of every) for (const t of titles) if (supports(e, t.type)) items.push({ e, t });
  if (restart) { checked.clear(); stats.clear(); psDirty = true; }   // start over also forgets the old numbers (they were counted while the server was slow)
  const ckey = (it) => pk(it.e) + '|' + it.t.type + ':' + it.t.id;
  const fresh = Date.now() - CHECK_FRESH_MS;
  const todo = items.filter((it) => !((checked.get(ckey(it)) || 0) > fresh));
  shuffle(todo);
  Object.assign(job, { running: true, stop: false, total: items.length, done: items.length - todo.length, started: Date.now(), ended: 0, err: '' });
  (async () => {
    await pool(todo, CHECK_CONC, async (it) => {
      if (job.stop || Date.now() - job.started > CHECK_MAX_MS) return;
      while (lookupsNow > 0 && !job.stop && Date.now() - job.started < CHECK_MAX_MS) await new Promise((r) => setTimeout(r, 500));   // viewers first
      try {
        const r = await runScraper(it.e, it.t.id, it.t.type, 1, 1, CHECK_SCRAPER_MS);
        const play = tally(it.e, r, false);
        if (play) { const alive = await probeLink(r.streams.find(playable)); const s = statOf(pk(it.e)); if (alive) s.alive++; else s.deadL++; }
      } catch (e) { /* one provider never stops the run */ }
      checked.set(ckey(it), Date.now()); if (checked.size > 5000) checked.delete(checked.keys().next().value);
      job.done++;
    });
  })().catch((e) => { job.err = String((e && e.message) || e).slice(0, 120); }).finally(() => { job.running = false; job.ended = Date.now(); psDirty = true; psSave(true); });
  return checkStatus();
}
globalThis.__providerCheck = { start: checkStart, stop: checkStop, status: checkStatus };
