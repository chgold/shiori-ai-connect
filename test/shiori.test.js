'use strict';
// node --test test/   — unit tests against a fake Shiori (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/shiori.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { path, int, v, safeUrl, text, hostOf, cleanBookmark, cleanTag } = require('../src/services/shioriApi');
const { testUsers, listen, token, call } = require('./helpers');

const mk = (id, title, url, tags, extra = {}) => ({ id, title, url, excerpt: `ex ${id}`, author: '', public: 0, hasContent: id % 2 === 1, hasArchive: false, hasEbook: false, createdAt: `2026-12-${String(10 + id).padStart(2, '0')} 10:00:00`, modifiedAt: '2026-12-24 10:00:00', tags: tags.map((n, i) => ({ id: 100 + i, name: n })), ...extra });
const ALL = [
  mk(40, 'Newest', 'https://example.com/a?token=SECRETTOKEN', ['read']),
  mk(39, 'Second', 'https://user:SECRETPW@www.example.org/b#frag', []),
  ...Array.from({ length: 33 }, (_, i) => mk(38 - i, `Old ${38 - i}`, `https://site${i % 3}.test/p${i}`, i % 4 === 0 ? [] : ['demo'])),
];
const seen = [];
function upstream() {
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      const u = new URL(req.url, 'http://x'); const p = u.pathname; const send = (st, body) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
      if (p === '/api/v1/auth/login') { const b = JSON.parse(raw); return b.username === 'ai-reader' && b.password === 'pw' ? send(200, { ok: true, message: { token: 'JWT.SECRET.TOKEN', expires: 1999999999 } }) : send(400, { ok: false, message: { error: 'bad' } }); }
      if (p === '/system/liveness') return send(200, { ok: true, message: { version: '1.8.0', commit: 'abc', date: 'd' } });
      if (req.headers.authorization !== 'Bearer JWT.SECRET.TOKEN') return send(401, { ok: false, message: { error: 'Authentication required' } });
      if (p === '/api/bookmarks') {
        let l = ALL; const kw = u.searchParams.get('keyword'); const tg = u.searchParams.get('tags');
        if (kw) l = l.filter((b) => `${b.title} ${b.url} ${b.excerpt}`.toLowerCase().includes(kw.toLowerCase())); if (tg) l = l.filter((b) => b.tags.some((t) => t.name === tg));
        const pg = Math.max(1, Number(u.searchParams.get('page') || 1)); return send(200, { ok: true, message: { bookmarks: l.slice((pg - 1) * 30, pg * 30), maxPage: Math.ceil(l.length / 30), page: pg } });
      }
      if (p === '/api/tags') return send(200, { ok: true, message: [{ id: 1, name: 'read', bookmark_count: 1, deleted: false }, { id: 2, name: 'demo', bookmark_count: 20, deleted: false }] });
      if (p === '/api/v1/tags/1') return send(200, { ok: true, message: { id: 1, name: 'read', bookmark_count: 1 } });
      if (p.startsWith('/api/v1/tags/')) return send(404, '404 page not found');
      if (/^\/api\/v1\/bookmarks\/\d+\/tags$/.test(p)) return send(200, { ok: true, message: [{ id: 1, name: 'read' }] });
      if (/^\/api\/v1\/bookmarks\/\d+\/readable$/.test(p)) return send(200, { ok: true, message: { content: '', html: '<div><p>Hello <b>world</b></p><script>alert(1)</script></div>' } });
      if (p === '/api/v1/auth/me') return send(200, { ok: true, message: { id: 3, username: 'ai-reader', owner: false, config: { Theme: '' }, password: 'LEAK' } });
      return send(404, '404 page not found');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
async function setup() {
  const up = await upstream();
  const app = createApp({ upstreamEnv: { SHIORI_URL: up.url, SHIORI_USERNAME: 'ai-reader', SHIORI_PASSWORD: 'pw' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const j = async (r) => (await r.json()).data;

test('manifest: 17 read-only tools named shiori.*, no login / token / add / update / delete / create / system tool', async () => {
  const t = await setup();
  try {
    const m = await (await fetch(`${t.s.base}/api/ai-connect/manifest`)).json();
    assert.equal(m.tools.length, 17);
    assert.ok(m.tools.every((x) => x.required_scope === 'read' && x.name.startsWith('shiori.')));
    assert.ok(!m.tools.some((x) => /login|token|refresh|^shiori\.(add|create|update|delete)|systemInfo|account/i.test(x.name)));
  } finally { t.close(); }
});

test('inbound auth: no token 401; unknown parameter 422; upstream sees only login + GET read routes', async () => {
  const t = await setup();
  try {
    assert.equal((await call(t.s.base, 'shiori.listBookmarks', null)).status, 401);
    assert.equal((await call(t.s.base, 'shiori.listBookmarks', t.tok, { evil: 1 })).status, 422);
    assert.equal((await call(t.s.base, 'shiori.listBookmarks', t.tok, {})).status, 200);
    await call(t.s.base, 'shiori.getBookmarkContent', t.tok, { id: 1 }); await call(t.s.base, 'shiori.listTags', t.tok, {}); await call(t.s.base, 'shiori.getCurrentUser', t.tok, {});
    assert.ok(seen.every((x) => x.method === 'GET' || x.url === '/api/v1/auth/login'), 'only GET + login');
    assert.ok(seen.every((x) => !/account|system\/info|cache|archive|ebook|\/ext|import|export/.test(x.url)), seen.map((x) => x.url).join());
    assert.ok(!seen.some((x) => /gopher/.test(JSON.stringify(x))));
  } finally { t.close(); }
});

test('input hardening: ids, limits, text refused with 422 before any upstream call', async () => {
  const t = await setup(); await call(t.s.base, 'shiori.listBookmarks', t.tok, {}); const n = seen.length;
  try {
    for (const [tool, body] of [['shiori.getBookmark', { id: 0 }], ['shiori.getBookmark', { id: -1 }], ['shiori.getBookmark', { id: '1 OR 1=1' }], ['shiori.getBookmark', { id: 1.5 }], ['shiori.getBookmark', {}], ['shiori.getBookmarkContent', { id: '../x' }],
      ['shiori.getBookmarkContent', { id: 1, max_chars: 5 }], ['shiori.getBookmarkContent', { id: 1, max_chars: 10000000 }], ['shiori.getTag', { id: 'x' }], ['shiori.getBookmarkTags', { id: 0 }], ['shiori.listBookmarks', { page: 0 }], ['shiori.listBookmarks', { page: 'a' }],
      ['shiori.listBookmarks', { keyword: 'a\u0000b' }], ['shiori.listBookmarks', { keyword: 'x'.repeat(201) }], ['shiori.listBookmarks', { tag: 'a,b' }], ['shiori.searchBookmarks', { query: '' }], ['shiori.getBookmarksByTag', { tag: '' }],
      ['shiori.getRecentBookmarks', { limit: 0 }], ['shiori.getRecentBookmarks', { limit: 5000 }], ['shiori.checkBookmarkExists', { url: 'ftp://x' }], ['shiori.checkBookmarkExists', { url: 'javascript:alert(1)' }], ['shiori.checkBookmarkExists', { url: 'not a url' }],
      ['shiori.getTopDomains', { limit: 0 }], ['shiori.listUntaggedBookmarks', { limit: 101 }]]) {
      const r = await call(t.s.base, tool, t.tok, body); assert.equal(r.status, 422, `${tool} ${JSON.stringify(body)}`);
    }
    assert.equal(seen.length, n, 'nothing was sent upstream');
    assert.equal(path('api', 'v1', 'tags', int(3)), '/api/v1/tags/3'); assert.throws(() => path('api', { int: 0 })); assert.equal(v.id('12', 'id'), 12);
  } finally { t.close(); }
});

test('bookmarks: paging, filters, search, tags, recent, find by id / url, counts, stats, domains, untagged', async () => {
  const t = await setup();
  try {
    const l = await j(await call(t.s.base, 'shiori.listBookmarks', t.tok, {})); assert.equal(l.count, 30); assert.equal(l.max_page, 2); assert.equal(l.bookmarks[0].title, 'Newest');
    const l2 = await j(await call(t.s.base, 'shiori.listBookmarks', t.tok, { page: 2 })); assert.equal(l2.count, 5);
    assert.equal((await j(await call(t.s.base, 'shiori.searchBookmarks', t.tok, { query: 'SECOND' }))).bookmarks[0].id, 39);
    assert.equal((await j(await call(t.s.base, 'shiori.getBookmarksByTag', t.tok, { tag: 'read' }))).count, 1);
    assert.equal((await j(await call(t.s.base, 'shiori.getRecentBookmarks', t.tok, { limit: 3 }))).bookmarks.map((b) => b.id).join(), '40,39,38');
    assert.equal((await j(await call(t.s.base, 'shiori.getBookmark', t.tok, { id: 6 }))).bookmark.id, 6);
    assert.equal((await call(t.s.base, 'shiori.getBookmark', t.tok, { id: 9999 })).status, 404);
    const ex = await j(await call(t.s.base, 'shiori.checkBookmarkExists', t.tok, { url: 'https://www.example.org/b' })); assert.equal(ex.exists, false);
    const ex2 = await j(await call(t.s.base, 'shiori.checkBookmarkExists', t.tok, { url: 'https://site0.test/p0/' })); assert.equal(ex2.exists, true);
    const ex3 = await j(await call(t.s.base, 'shiori.checkBookmarkExists', t.tok, { url: 'https://site1.test/p1#x' })); assert.equal(ex3.exists, true); assert.equal(ex3.count, 1);
    assert.equal((await j(await call(t.s.base, 'shiori.countBookmarks', t.tok, {}))).total, 35);
    assert.equal((await j(await call(t.s.base, 'shiori.countBookmarks', t.tok, { tag: 'demo' }))).total, 24);
    const un = await j(await call(t.s.base, 'shiori.listUntaggedBookmarks', t.tok, { limit: 100 })); assert.ok(un.count > 1 && un.bookmarks.every((b) => b.tags.length === 0));
    const dm = await j(await call(t.s.base, 'shiori.getTopDomains', t.tok, {})); assert.ok(dm.domains.length >= 4 && dm.domains[0].bookmarks >= dm.domains[1].bookmarks);
    const st = await j(await call(t.s.base, 'shiori.getLibraryStats', t.tok, {})); assert.equal(st.total, 35); assert.equal(st.top_tags[0].tag, 'demo'); assert.ok(st.newest_saved > st.oldest_saved);
  } finally { t.close(); }
});

test('tags, content, user, server', async () => {
  const t = await setup();
  try {
    assert.equal((await j(await call(t.s.base, 'shiori.listTags', t.tok, {}))).count, 2);
    assert.deepEqual((await j(await call(t.s.base, 'shiori.listTags', t.tok, { search: 'DEM' }))).tags.map((x) => x.name), ['demo']);
    assert.equal((await j(await call(t.s.base, 'shiori.getTag', t.tok, { id: 1 }))).tag.name, 'read'); assert.equal((await call(t.s.base, 'shiori.getTag', t.tok, { id: 77 })).status, 404);
    assert.equal((await j(await call(t.s.base, 'shiori.getBookmarkTags', t.tok, { id: 1 }))).count, 1);
    const c = await j(await call(t.s.base, 'shiori.getBookmarkContent', t.tok, { id: 1 })); assert.equal(c.content_text, 'Hello world'); assert.equal(c.has_text, true);
    assert.equal((await j(await call(t.s.base, 'shiori.getBookmarkContent', t.tok, { id: 1, max_chars: 100 }))).content_text.length <= 130, true);
    assert.deepEqual((await j(await call(t.s.base, 'shiori.getCurrentUser', t.tok, {}))).user, { id: 3, username: 'ai-reader', owner: false });
    assert.equal((await j(await call(t.s.base, 'shiori.getServerVersion', t.tok, {}))).version, '1.8.0'); assert.equal((await j(await call(t.s.base, 'shiori.getServerHealth', t.tok, {}))).ok, true);
  } finally { t.close(); }
});

test('no secrets: JWT, password, url credentials and secret query values are never returned', async () => {
  const t = await setup();
  try {
    for (const [tool, body] of [['shiori.listBookmarks', {}], ['shiori.getBookmark', { id: 40 }], ['shiori.getBookmark', { id: 39 }], ['shiori.searchBookmarks', { query: 'new' }], ['shiori.getRecentBookmarks', {}], ['shiori.checkBookmarkExists', { url: 'https://example.com/a' }], ['shiori.getCurrentUser', {}], ['shiori.getLibraryStats', {}], ['shiori.listTags', {}], ['shiori.getBookmarkContent', { id: 1 }]]) {
      const txt = JSON.stringify(await (await call(t.s.base, tool, t.tok, body)).json());
      assert.ok(!/SECRETPW|SECRETTOKEN|JWT\.SECRET|LEAK|"pw"/.test(txt), `${tool}: ${txt.slice(0, 200)}`);
    }
    assert.equal(safeUrl('https://u:p@h.org/a?token=T&x=1'), 'https://h.org/a?token=***&x=1'); assert.equal(text('<p>a</p><script>x</script><b>b</b>'), 'a\n b'); assert.equal(hostOf('https://www.a.org/x'), 'a.org');
    assert.ok(!('config' in cleanBookmark(ALL[0])) && cleanTag({ id: 1, name: 'x', bookmark_count: 2, deleted: false }).deleted === undefined);
  } finally { t.close(); }
});

test('a rejected login answers 502 upstream_auth_error without leaking the password; unreachable 502', async () => {
  const up = await upstream(); const app = createApp({ upstreamEnv: { SHIORI_URL: up.url, SHIORI_USERNAME: 'ai-reader', SHIORI_PASSWORD: 'wrongpw' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app);
  try { const tok = await token(s.base, { user: 'reader', scope: 'read' }); const r = await call(s.base, 'shiori.listBookmarks', tok); assert.equal(r.status, 502); assert.ok(!/wrongpw/.test(JSON.stringify(await r.json()))); } finally { s.srv.close(); up.srv.close(); }
  const app2 = createApp({ upstreamEnv: { SHIORI_URL: 'http://127.0.0.1:9', SHIORI_USERNAME: 'x', SHIORI_PASSWORD: 'x' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s2 = await listen(app2);
  try { const tok = await token(s2.base, { user: 'reader', scope: 'read' }); assert.equal((await call(s2.base, 'shiori.listBookmarks', tok)).status, 502); } finally { s2.srv.close(); }
});

test('a redirect from upstream is refused, not followed', async () => {
  const srv = http.createServer((req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:9/evil' }); res.end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const app = createApp({ upstreamEnv: { SHIORI_URL: `http://127.0.0.1:${srv.address().port}`, SHIORI_USERNAME: 'a', SHIORI_PASSWORD: 'b' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app);
  try { const tok = await token(s.base, { user: 'reader', scope: 'read' }); assert.equal((await call(s.base, 'shiori.listBookmarks', tok)).status, 502); } finally { s.srv.close(); srv.close(); }
});
