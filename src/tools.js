'use strict';
/**
 * Shiori AI Connect — core (free) tools. READ ONLY: every tool has required_scope 'read'. Adding, editing, deleting, tagging and archiving: Pro (separate package, user
 * confirmation needed there). Built against Shiori 1.8.0 — Deep Research round 446; every route was called live with a plain (non-admin) account.
 * IMPORTANT: Shiori keeps ONE shared library per instance. Every account sees every bookmark (verified live: a non-admin account lists and reads the readable text of bookmarks
 * another account created). The tools therefore describe "the bookmarks of this Shiori instance", not "of the service account".
 * Not in the core: the login / refresh tokens (the 1.x login / refreshtoken tools are gone), system info (admin only, 403 for a plain account), account management,
 * bookmark create / update / delete / tag create (write -> Pro), archive / ebook file routes.
 */
const { v, bad, fail, safeUrl, text, hostOf, cleanTag, cleanBookmark } = require('./services/shioriApi');

function intIn(p, k, def, min, max) { if (p[k] === undefined || p[k] === null || p[k] === '') return def; return v.int(p[k], k, min, max); }
const S = {
  limit: (def, max) => ({ type: 'integer', description: `items to return (default ${def}, max ${max})` }),
  page: { type: 'integer', description: 'page number, 1-based (default 1; Shiori pages hold up to 30 bookmarks)' },
  keyword: { type: 'string', description: 'word or phrase searched in title, URL, excerpt and saved text (max 200 characters)' },
  tag: { type: 'string', description: 'tag name, exactly as listTags returns it' },
  id: { type: 'integer', description: 'bookmark id, as the bookmark lists return it' },
};
const PAGE_CAP = 100; // 100 pages = about 3000 bookmarks per scan

function tools(api) {
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `shiori.${name}`,
    description,
    required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const req = (p, k) => { if (p[k] === undefined || p[k] === null || p[k] === '') throw bad(`${k} is required`); return p[k]; };
  const page = (p) => intIn(p, 'page', 1, 1, 100000);
  async function onePage(p, filter) {
    const r = await api.bookmarkPage({ page: page(p), keyword: filter.keyword, tags: filter.tags });
    const list = (r.bookmarks || []).map(cleanBookmark);
    return { page: r.page || page(p), max_page: r.maxPage || 0, count: list.length, bookmarks: list };
  }
  /** Walk pages (newest first) until the callback says stop, up to PAGE_CAP pages. */
  async function scan(filter, each) {
    let pg = 1; let maxPage = 1; let n = 0;
    while (pg <= maxPage && pg <= PAGE_CAP) {
      const r = await api.bookmarkPage({ page: pg, keyword: filter.keyword, tags: filter.tags });
      maxPage = r.maxPage || 0; const list = r.bookmarks || []; n += list.length;
      for (const b of list) if (each(b) === false) return { scanned: n, capped: false };
      if (!list.length) break; pg += 1;
    }
    return { scanned: n, capped: maxPage > PAGE_CAP };
  }
  const normUrl = (u) => { try { const x = new URL(u); x.hash = ''; x.pathname = x.pathname.replace(/\/+$/, '') || '/'; let s = x.toString(); if (s.endsWith('/') && x.pathname === '/' && !x.search) s = s.slice(0, -1); return s.toLowerCase(); } catch (_e) { return String(u).toLowerCase(); } };

  add('listBookmarks', 'List the bookmarks of this Shiori instance (newest first), one page (up to 30) at a time, optionally filtered by a keyword and a tag. Shiori has one shared library: every account sees every bookmark.', {
    page: S.page, keyword: S.keyword, tag: S.tag,
  }, [], async (p) => onePage(p, { keyword: p.keyword === undefined ? undefined : v.text(p.keyword, 'keyword'), tags: p.tag === undefined ? undefined : v.tag(p.tag) }));
  add('searchBookmarks', 'Search the bookmarks for a word or phrase in the title, URL, excerpt or saved text (Shiori search), newest first, optionally limited to one tag. Paged.', {
    query: S.keyword, tag: S.tag, page: S.page,
  }, ['query'], async (p) => onePage(p, { keyword: v.text(req(p, 'query'), 'query'), tags: p.tag === undefined ? undefined : v.tag(p.tag) }));
  add('getBookmarksByTag', 'List the bookmarks that carry one tag, newest first. Paged.', { tag: S.tag, page: S.page }, ['tag'], async (p) => onePage(p, { tags: v.tag(req(p, 'tag')) }));
  add('getRecentBookmarks', 'List the most recently saved bookmarks (newest first).', { limit: S.limit(10, 100) }, [], async (p) => {
    const limit = intIn(p, 'limit', 10, 1, 100); const out = [];
    await scan({}, (b) => { out.push(cleanBookmark(b)); return out.length < limit; });
    return { count: out.length, bookmarks: out };
  });
  add('getBookmark', 'Get one bookmark by its id: title, URL, excerpt, tags, public flag, whether saved text / archive / ebook exist, dates. (Shiori has no single-bookmark route, so the library is scanned, up to about 3000 bookmarks.)', { id: S.id }, ['id'], async (p) => {
    const id = v.id(req(p, 'id'), 'id'); let found = null;
    const r = await scan({}, (b) => { if (b.id === id) { found = b; return false; } return true; });
    if (!found) throw fail(r.capped ? 'Not found in the first 3000 bookmarks' : 'Not found', 'not_found', 404);
    return { bookmark: cleanBookmark(found) };
  });
  add('checkBookmarkExists', 'Check whether a URL is already bookmarked (exact match, ignoring a trailing slash and the #fragment). The URL is only compared with the saved ones; nothing is fetched.', { url: { type: 'string', description: 'absolute http(s) URL' } }, ['url'], async (p) => {
    const want = normUrl(v.url(req(p, 'url'))); const hits = [];
    const r = await scan({}, (b) => { if (normUrl(b.url) === want) hits.push(cleanBookmark(b)); return true; });
    return { exists: hits.length > 0, count: hits.length, bookmarks: hits, scanned: r.scanned, scan_capped: r.capped };
  });
  add('countBookmarks', 'Count the bookmarks (all, or matching a keyword and / or a tag) without returning them; counts up to about 3000.', { keyword: S.keyword, tag: S.tag }, [], async (p) => {
    const f = { keyword: p.keyword === undefined ? undefined : v.text(p.keyword, 'keyword'), tags: p.tag === undefined ? undefined : v.tag(p.tag) };
    let total = 0; const r = await scan(f, () => { total += 1; return true; });
    return { total, capped: r.capped };
  });
  add('listUntaggedBookmarks', 'List the bookmarks that have no tag (candidates for tidying), newest first.', { limit: S.limit(25, 100) }, [], async (p) => {
    const limit = intIn(p, 'limit', 25, 1, 100); const out = [];
    const r = await scan({}, (b) => { if (!(b.tags || []).length) out.push(cleanBookmark(b)); return out.length < limit; });
    return { count: out.length, bookmarks: out, scan_capped: r.capped };
  });
  add('getTopDomains', 'Rank the sites (host names) of the saved bookmarks by number of bookmarks.', { limit: S.limit(20, 100) }, [], async (p) => {
    const limit = intIn(p, 'limit', 20, 1, 100); const m = new Map();
    const r = await scan({}, (b) => { const h = hostOf(b.url); if (h) m.set(h, (m.get(h) || 0) + 1); return true; });
    const domains = [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([domain, bookmarks]) => ({ domain, bookmarks }));
    return { count: domains.length, domains, scanned: r.scanned, scan_capped: r.capped };
  });
  add('getLibraryStats', 'Summarise the library: total bookmarks, how many are untagged, public, have saved text / archive / ebook, the busiest tags and the newest and oldest save date.', {}, [], async () => {
    const st = { total: 0, untagged: 0, public: 0, with_content: 0, with_archive: 0, with_ebook: 0 }; let newest = null; let oldest = null; const tc = new Map();
    const r = await scan({}, (b) => {
      st.total += 1; if (!(b.tags || []).length) st.untagged += 1; if (b.public === 1 || b.public === true) st.public += 1; if (b.hasContent) st.with_content += 1; if (b.hasArchive) st.with_archive += 1; if (b.hasEbook) st.with_ebook += 1;
      for (const t of b.tags || []) tc.set(t.name, (tc.get(t.name) || 0) + 1);
      if (b.createdAt) { if (!newest || b.createdAt > newest) newest = b.createdAt; if (!oldest || b.createdAt < oldest) oldest = b.createdAt; }
      return true;
    });
    return { ...st, newest_saved: newest, oldest_saved: oldest, top_tags: [...tc.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([tag, bookmarks]) => ({ tag, bookmarks })), scanned: r.scanned, scan_capped: r.capped };
  });
  add('getBookmarkContent', 'Get the saved readable text of a bookmark (plain text, up to max_chars, default 20000) — only when Shiori has stored it (hasContent). The page is never re-fetched.', {
    id: S.id, max_chars: { type: 'integer', description: 'maximum characters of text (default 20000, max 100000)' },
  }, ['id'], async (p) => {
    const id = v.id(req(p, 'id'), 'id'); const max = intIn(p, 'max_chars', 20000, 100, 100000); const r = await api.readable(id);
    const t = text((r && (r.html || r.content)) || '', max);
    return { id, has_text: t.length > 0, content_text: t };
  });
  add('listTags', 'List the tags of the library with the number of bookmarks of each, optionally filtered by name.', { search: { type: 'string', description: 'only tags whose name contains this text (case-insensitive)' } }, [], async (p) => {
    let l = (await api.tags()).map(cleanTag); if (p.search !== undefined) { const s = v.text(p.search, 'search', 100).toLowerCase(); l = l.filter((t) => String(t.name).toLowerCase().includes(s)); }
    return { count: l.length, tags: l };
  });
  add('getTag', 'Get one tag by id (name and number of bookmarks).', { id: { type: 'integer', description: 'tag id, as listTags returns it' } }, ['id'], async (p) => ({ tag: cleanTag(await api.tag(v.id(req(p, 'id'), 'id'))) }));
  add('getBookmarkTags', 'List the tags of one bookmark.', { id: S.id }, ['id'], async (p) => { const id = v.id(req(p, 'id'), 'id'); const l = (await api.bookmarkTags(id)).map(cleanTag); return { id, count: l.length, tags: l }; });
  add('getCurrentUser', 'Get the service account (id, user name, owner flag and display preferences). No password or token.', {}, [], async () => {
    const u = await api.me(); return { user: { id: u.id, username: u.username, owner: !!u.owner } };
  });
  add('getServerVersion', 'Get the Shiori server version, commit and build date.', {}, [], async () => { const l = await api.liveness(); return { version: l.version || null, commit: l.commit || null, date: l.date || null }; });
  add('getServerHealth', 'Check that the Shiori server is up (liveness) and report its version.', {}, [], async () => { const l = await api.liveness(); return { ok: true, version: l.version || null }; });
  return T;
}
module.exports = { tools };
