'use strict';
/**
 * Shiori upstream client (Shiori 1.8.0) with ONE operator credential: the user name + password of a dedicated plain (non-admin) Shiori account.
 * The client logs in (POST /api/v1/auth/login) and keeps the JWT in memory only. It is never returned, logged or put in an error message.
 *
 * ENV (operator only, never taken from a tool call):
 *   SHIORI_URL       base URL of Shiori, e.g. http://127.0.0.1:8080
 *   SHIORI_USERNAME  user name of the service account (a plain user, not an owner/admin)
 *   SHIORI_PASSWORD  its password
 *
 * IMPORTANT (verified live, Deep Research round 446): Shiori bookmarks belong to the whole instance, not to an account. Every account (admin or not) lists, reads and fetches
 * the readable text of ALL bookmarks. Shiori has no per-user bookmark privacy; the account level only gates account management and system info (403 for non-admin).
 * So the service account sees the entire library; run one sidecar per Shiori instance and treat the instance as one shared library.
 *
 * Upstream calls: POST /api/v1/auth/login, GET /api/bookmarks (legacy list), GET /api/tags, GET /api/v1/tags/{id}, GET /api/v1/bookmarks/{id}/tags,
 * GET /api/v1/bookmarks/{id}/readable, GET /api/v1/auth/me, GET /system/liveness. Nothing else is ever called: no create / edit / delete, no /bookmark/{id}/archive
 * file routes, no account admin, no cache refresh, no extension / import / export routes. Paths are built from typed segments, the final URL is re-parsed and refused
 * unless its path is byte-identical; redirects are never followed; answers are capped in bytes; every call has a timeout.
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 20000;
const MAX_BYTES = 4 * 1024 * 1024;

function fail(message, code, statusCode) { return Object.assign(new Error(message), { code, statusCode }); }
const bad = (m) => fail(m, 'validation_error', 422);

const v = {
  id(val, k = 'id') {
    const n = typeof val === 'string' && /^\d{1,10}$/.test(val) ? Number(val) : val;
    if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw bad(`${k} must be a positive integer`);
    return n;
  },
  text(val, k, max = 200) {
    if (typeof val !== 'string' || val.length < 1 || val.length > max) throw bad(`${k} must be a string of 1 to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  tag(val, k = 'tag') { const t = v.text(val, k, 100); if (/[,]/.test(t)) throw bad(`${k} must not contain a comma`); return t; },
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,12}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
  url(val, k = 'url') { const t = v.text(val, k, 2000); let u; try { u = new URL(t); } catch (_e) { throw bad(`${k} must be an absolute http(s) URL`); } if (!/^https?:$/.test(u.protocol)) throw bad(`${k} must be an absolute http(s) URL`); return t; },
};

/** Typed path: strings are constants of ours, {int} positive integers. */
function path(...parts) {
  const out = [];
  for (const p of parts) {
    if (typeof p === 'string') { out.push(p); continue; }
    if (p && Number.isInteger(p.int) && p.int > 0) { out.push(String(p.int)); continue; }
    throw fail('invalid path part', 'internal_error', 500);
  }
  return '/' + out.join('/');
}
const int = (n) => ({ int: n });

function config(env = process.env) {
  return { base: String(env.SHIORI_URL || '').replace(/\/+$/, ''), user: env.SHIORI_USERNAME || '', pass: env.SHIORI_PASSWORD || '' };
}
function qs(params) {
  const q = new URLSearchParams();
  for (const [k, val] of Object.entries(params || {})) { if (val === undefined || val === null || val === '') continue; q.set(k, String(val)); }
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** A bookmark URL without credentials, with secret-looking query values masked (saved links often carry tokens). */
function safeUrl(u) {
  if (typeof u !== 'string' || !u) return u || null;
  try {
    const x = new URL(u); x.username = ''; x.password = '';
    for (const k of [...x.searchParams.keys()]) if (/token|key|secret|pass|auth|sig|session|code|apikey|api_key|hash|jwt/i.test(k)) x.searchParams.set(k, '***');
    return x.toString();
  } catch (_e) { return null; }
}
function text(html, max) {
  if (typeof html !== 'string') return '';
  const t = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  return max && t.length > max ? t.slice(0, max) + ' ...[truncated]' : t;
}
const cleanTag = (t) => ({ id: t.id, name: t.name, bookmark_count: typeof t.bookmark_count === 'number' ? t.bookmark_count : undefined });
const cleanBookmark = (b) => ({
  id: b.id, title: b.title || null, url: safeUrl(b.url), excerpt: b.excerpt || '', author: b.author || null,
  tags: (b.tags || []).map((t) => t.name), public: b.public === 1 || b.public === true,
  has_content: !!b.hasContent, has_archive: !!b.hasArchive, has_ebook: !!b.hasEbook,
  created_at: b.createdAt || null, modified_at: b.modifiedAt || null,
});
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (_e) { return null; } };

function createClient(env = process.env) {
  let tokenCache = null;
  function target(apiPath, query) {
    const c = config(env);
    if (!c.base) throw fail('SHIORI_URL is not configured', 'config_error', 500);
    if (typeof apiPath !== 'string' || !apiPath.startsWith('/') || apiPath.startsWith('//')) throw fail('invalid upstream path', 'internal_error', 500);
    const baseUrl = new URL(c.base);
    const expected = baseUrl.pathname.replace(/\/+$/, '') + apiPath;
    const url = `${c.base}${apiPath}${qs(query)}`;
    const parsed = new URL(url);
    if (parsed.pathname !== expected || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    return { c, url };
  }
  async function send(method, apiPath, { query, json, headers = {}, maxBytes = MAX_BYTES } = {}) {
    const { url } = target(apiPath, query);
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url, { method, redirect: 'manual', signal: ctl.signal, headers: { Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: json ? JSON.stringify(json) : undefined });
    } catch (e) { clearTimeout(timer); throw fail(`Shiori is not reachable: ${e.name === 'AbortError' ? 'timeout' : e.message}`, 'upstream_unreachable', 502); }
    if ([301, 302, 303, 307, 308].includes(res.status)) { clearTimeout(timer); throw fail(`Shiori answered a redirect (${res.status})`, 'shiori_error', 502); }
    try {
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > maxBytes) { over = true; res.body.destroy(); reject(fail(`Shiori answer is larger than ${maxBytes} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      return { res, buf: Buffer.concat(chunks) };
    } catch (e) { if (e.code === 'too_large') throw e; throw fail(`Shiori answer could not be read: ${e.message}`, 'shiori_error', 502); } finally { clearTimeout(timer); }
  }
  async function login(force) {
    if (tokenCache && !force) return tokenCache;
    const c = config(env);
    if (!c.user || !c.pass) throw fail('SHIORI_USERNAME / SHIORI_PASSWORD are not configured', 'config_error', 500);
    const { res, buf } = await send('POST', path('api', 'v1', 'auth', 'login'), { json: { username: c.user, password: c.pass }, maxBytes: 16384 });
    let tok = null; try { const j = JSON.parse(buf.toString('utf8')); tok = j && j.message && j.message.token; } catch (_e) { /* below */ }
    if (!res.ok || !tok) throw fail('Shiori refused the login (check SHIORI_USERNAME / SHIORI_PASSWORD)', 'upstream_auth_error', 502);
    tokenCache = tok; return tokenCache;
  }
  function upstreamError(res) {
    if (res.status === 401) return fail('Shiori refused the service account (401)', 'upstream_auth_error', 502);
    if (res.status === 403) return fail('The service account is not allowed to do this (403)', 'forbidden', 403);
    if (res.status === 404) return fail('Not found', 'not_found', 404);
    if (res.status === 400) return fail('Shiori refused the request (400)', 'shiori_error', 422);
    return fail(`Shiori answered HTTP ${res.status}`, 'shiori_error', 502);
  }
  async function authed(apiPath, query, { maxBytes } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const tok = await login(attempt > 0);
      const r = await send('GET', apiPath, { query, headers: { Authorization: `Bearer ${tok}` }, maxBytes });
      if (r.res.status === 401 && attempt === 0) { tokenCache = null; continue; }
      if (!r.res.ok) throw upstreamError(r.res);
      let j; try { j = JSON.parse(r.buf.toString('utf8')); } catch (_e) { throw fail('Shiori answered a non-JSON body (route not available in this Shiori version?)', 'shiori_error', 502); }
      if (j && j.ok === false) throw fail('Shiori reported an error', 'shiori_error', 502);
      return j && j.message !== undefined ? j.message : j;
    }
    throw fail('Shiori refused the service account (401)', 'upstream_auth_error', 502);
  }
  const bookmarkPage = (p) => authed(path('api', 'bookmarks'), { page: p.page, keyword: p.keyword, tags: p.tags });
  const tags = () => authed(path('api', 'tags'));
  const tag = (id) => authed(path('api', 'v1', 'tags', int(id)));
  const bookmarkTags = (id) => authed(path('api', 'v1', 'bookmarks', int(id), 'tags'));
  const readable = (id) => authed(path('api', 'v1', 'bookmarks', int(id), 'readable'), undefined, { maxBytes: 3 * 1024 * 1024 });
  const me = () => authed(path('api', 'v1', 'auth', 'me'));
  async function liveness() { const { res, buf } = await send('GET', path('system', 'liveness'), { maxBytes: 4096 }); if (!res.ok) throw upstreamError(res); try { const j = JSON.parse(buf.toString('utf8')); return j.message || j; } catch (_e) { throw fail('Shiori answered a non-JSON body', 'shiori_error', 502); } }
  return { bookmarkPage, tags, tag, bookmarkTags, readable, me, liveness, login: () => login(false), cfg: () => config(env) };
}

module.exports = { createClient, path, int, v, fail, bad, qs, config, safeUrl, text, hostOf, cleanTag, cleanBookmark };
