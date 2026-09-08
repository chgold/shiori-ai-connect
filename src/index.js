'use strict';
/*
 * Shiori AI Connect — Servio Protocol sidecar
 * Wraps the Shiori REST API (self-hosted bookmark manager, a Pocket alternative, Go single-binary).
 *
 * AUTH: JWT via login. The sidecar caches a token in-process to stay effectively stateless per call:
 *   POST /api/v1/auth/login {username,password,remember_me:true} -> {token, expires} (30 days).
 *   Token is cached; refreshed via POST /api/v1/auth/refresh when within 1h of expiry.
 *   Header on every authed call: Authorization: Bearer <token>.
 *
 * BASE URL (self-hosted): http://<host>:8080
 * API SPLIT (v1.8.0): auth + tags + readable + system live under /api/v1/;
 *   bookmarks CRUD lives under the LEGACY /api/ (GET/POST/PUT/DELETE /api/bookmarks).
 *   Both accept the same Bearer token. /system/liveness has NO /api/v1/ prefix.
 *
 * ENV:
 *   SHIORI_URL      (e.g. http://localhost:8080)
 *   SHIORI_USERNAME
 *   SHIORI_PASSWORD
 *   PORT            (default 3318)
 *   AICONNECT_EDITION (free|pro, default free)
 */

const express = require('express');
const fetch = require('node-fetch');

const EDITION = (process.env.AICONNECT_EDITION || 'free').toLowerCase();

function config() {
  const base = (process.env.SHIORI_URL || '').replace(/\/+$/, '');
  const username = process.env.SHIORI_USERNAME || '';
  const password = process.env.SHIORI_PASSWORD || '';
  return { base, username, password };
}

// In-process token cache: { token, expiresMs }
let tokenCache = { token: '', expiresMs: 0 };

async function rawRequest(path, { method = 'GET', query, body, token } = {}) {
  const { base } = config();
  if (!base) { const e = new Error('SHIORI_URL not configured'); e.statusCode = 500; e.code = 'config_error'; throw e; }

  let url = base + path;
  if (query && Object.keys(query).length) {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      usp.append(k, String(v));
    }
    const qs = usp.toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  }

  const headers = { 'Accept': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const opts = { method, headers };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }

  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    const e = new Error(`Shiori request failed: ${err.message}`);
    e.statusCode = 502; e.code = 'upstream_unreachable'; throw e;
  }

  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { raw: text }; } }

  if (!res.ok) {
    const e = new Error((data && (data.message || data.error)) || `Shiori API error ${res.status}`);
    e.statusCode = res.status;
    e.code = res.status === 401 ? 'auth_error'
      : res.status === 403 ? 'forbidden'
      : res.status === 404 ? 'not_found'
      : res.status === 400 ? 'bad_request' : 'api_error';
    throw e;
  }
  return data;
}

// Perform a login and populate the token cache. Returns the login payload {token, expires}.
async function doLogin() {
  const { username, password } = config();
  if (!username || !password) { const e = new Error('SHIORI_USERNAME / SHIORI_PASSWORD not configured'); e.statusCode = 500; e.code = 'config_error'; throw e; }
  const data = await rawRequest('/api/v1/auth/login', { method: 'POST', body: { username, password, remember_me: true } });
  const payload = (data && data.message) || data || {};
  const token = payload.token || (data && data.token);
  const expires = payload.expires || (data && data.expires);
  if (!token) { const e = new Error('Shiori login returned no token'); e.statusCode = 502; e.code = 'auth_error'; throw e; }
  tokenCache = { token, expiresMs: (expires ? expires * 1000 : Date.now() + 30 * 24 * 3600 * 1000) };
  return { token, expires };
}

// Return a valid cached token, logging in / refreshing as needed (refresh window = 1h before expiry).
async function ensureToken() {
  const now = Date.now();
  if (tokenCache.token && now < tokenCache.expiresMs - 3600 * 1000) return tokenCache.token;
  if (tokenCache.token && now < tokenCache.expiresMs) {
    try {
      const data = await rawRequest('/api/v1/auth/refresh', { method: 'POST', token: tokenCache.token });
      const payload = (data && data.message) || data || {};
      const token = payload.token || (data && data.token);
      const expires = payload.expires || (data && data.expires);
      if (token) { tokenCache = { token, expiresMs: (expires ? expires * 1000 : Date.now() + 30 * 24 * 3600 * 1000) }; return token; }
    } catch (_) { /* fall through to fresh login */ }
  }
  await doLogin();
  return tokenCache.token;
}

// Authenticated request helper: ensures a token, retries once on 401 with a fresh login.
async function authed(path, opts = {}) {
  const token = await ensureToken();
  try {
    return await rawRequest(path, { ...opts, token });
  } catch (err) {
    if (err.statusCode === 401) {
      tokenCache = { token: '', expiresMs: 0 };
      const fresh = await ensureToken();
      return rawRequest(path, { ...opts, token: fresh });
    }
    throw err;
  }
}

const tools = [
  {
    name: 'shiori.login',
    description: 'Log in (using the configured credentials) and prime the token cache. Returns token expiry info.',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {} },
    handler: async () => { const r = await doLogin(); return { authenticated: true, expires: r.expires }; },
  },
  {
    name: 'shiori.getme',
    description: 'Get the current authenticated account (id, username, owner, config).',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {} },
    handler: async () => authed('/api/v1/auth/me'),
  },
  {
    name: 'shiori.refreshtoken',
    description: 'Force-refresh the cached JWT (new 30-day token).',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {} },
    handler: async () => {
      const token = await ensureToken();
      const data = await rawRequest('/api/v1/auth/refresh', { method: 'POST', token });
      const payload = (data && data.message) || data || {};
      if (payload.token) tokenCache = { token: payload.token, expiresMs: (payload.expires ? payload.expires * 1000 : Date.now() + 30 * 24 * 3600 * 1000) };
      return { refreshed: true, expires: payload.expires };
    },
  },
  {
    name: 'shiori.listbookmarks',
    description: 'List bookmarks (legacy API). Filter by keyword/tags with pagination.',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {
      page: { type: 'integer', description: 'Page number (1-based).' },
      keyword: { type: 'string', description: 'Search keyword.' },
      tags: { type: 'string', description: 'Comma-separated tags filter.' },
    } },
    handler: async (a) => authed('/api/bookmarks', { query: { page: a.page, keyword: a.keyword, tags: a.tags } }),
  },
  {
    name: 'shiori.addbookmark',
    description: 'Add a bookmark (legacy API). tags is an array of {name} objects.',
    required_scope: 'write',
    input_schema: { type: 'object', required: ['url'], properties: {
      url: { type: 'string', description: 'Bookmark URL.' },
      title: { type: 'string', description: 'Title (auto-fetched if omitted).' },
      excerpt: { type: 'string', description: 'Short description.' },
      tags: { type: 'array', description: 'Array of {name} tag objects.', items: { type: 'object' } },
      createArchive: { type: 'boolean', description: 'Create an offline archive.' },
      createEbook: { type: 'boolean', description: 'Create an ebook.' },
    } },
    handler: async (a) => authed('/api/bookmarks', { method: 'POST', body: {
      url: a.url, title: a.title, excerpt: a.excerpt, tags: a.tags, createArchive: a.createArchive, createEbook: a.createEbook,
    } }),
  },
  {
    name: 'shiori.updatebookmark',
    description: 'Update bookmarks (legacy bulk PUT). Provide the bookmark object(s) with ids.',
    required_scope: 'write',
    input_schema: { type: 'object', required: ['ids'], properties: {
      ids: { type: 'array', description: 'Bookmark ids to update.', items: { type: 'integer' } },
      title: { type: 'string', description: 'New title.' },
      excerpt: { type: 'string', description: 'New excerpt.' },
      tags: { type: 'array', description: 'Tags to set (array of {name}).', items: { type: 'object' } },
    } },
    handler: async (a) => authed('/api/bookmarks', { method: 'PUT', body: {
      ids: a.ids, title: a.title, excerpt: a.excerpt, tags: a.tags,
    } }),
  },
  {
    name: 'shiori.deletebookmarks',
    description: 'Delete bookmarks by ids (legacy API).',
    required_scope: 'write',
    input_schema: { type: 'object', required: ['ids'], properties: {
      ids: { type: 'array', description: 'Bookmark ids to delete.', items: { type: 'integer' } },
    } },
    handler: async (a) => authed('/api/bookmarks', { method: 'DELETE', body: a.ids }),
  },
  {
    name: 'shiori.getreadable',
    description: 'Get the readable (parsed) content and HTML of a bookmark by id.',
    required_scope: 'read',
    input_schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'integer', description: 'Bookmark id.' },
    } },
    handler: async (a) => authed(`/api/v1/bookmarks/${encodeURIComponent(a.id)}/readable`),
  },
  {
    name: 'shiori.listtags',
    description: 'List tags (v1 API), optionally with bookmark counts or filtered by search/bookmark.',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {
      with_bookmark_count: { type: 'boolean', description: 'Include per-tag bookmark counts.' },
      search: { type: 'string', description: 'Filter tags by name.' },
      bookmark_id: { type: 'integer', description: 'Only tags for this bookmark.' },
    } },
    handler: async (a) => authed('/api/v1/tags', { query: { with_bookmark_count: a.with_bookmark_count, search: a.search, bookmark_id: a.bookmark_id } }),
  },
  {
    name: 'shiori.createtag',
    description: 'Create a tag (v1 API).',
    required_scope: 'write',
    input_schema: { type: 'object', required: ['name'], properties: {
      name: { type: 'string', description: 'Tag name.' },
    } },
    handler: async (a) => authed('/api/v1/tags', { method: 'POST', body: { name: a.name } }),
  },
  {
    name: 'shiori.systeminfo',
    description: 'Get system info (version, database, os). Requires an admin/owner account.',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {} },
    handler: async () => authed('/api/v1/system/info'),
  },
  {
    name: 'shiori.liveness',
    description: 'Health check (no auth). Note: this endpoint has no /api/v1/ prefix.',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {} },
    handler: async () => rawRequest('/system/liveness'),
  },
];

function loadPro() {
  if (EDITION !== 'pro') return [];
  try {
    const mod = require('../../pro/shiori-ai-connect-pro');
    if (mod && typeof mod.proTools === 'function') return mod.proTools({ authed, rawRequest }) || [];
  } catch (_) { /* pro package not installed */ }
  return [];
}

function allTools() {
  return [...tools, ...loadPro()];
}

function buildManifest() {
  return {
    protocol: 'servio/1.0',
    name: 'shiori-ai-connect',
    version: '1.0.0',
    description: 'Shiori bookmark-manager tools over the Shiori v1 + legacy API.',
    tools: allTools().map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
      required_scope: t.required_scope,
    })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/health', (_req, res) => res.json({ ok: true, tools: allTools().length }));

  app.get('/api/aiconnect-manifest', (_req, res) => res.json(buildManifest()));

  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const tool = allTools().find((t) => t.name === req.params.name);
    if (!tool) return res.status(404).json({ success: false, code: 'tool_not_found', error: `Unknown tool: ${req.params.name}` });
    try {
      const data = await tool.handler(req.body || {});
      return res.json({ success: true, data });
    } catch (err) {
      const status = err.statusCode || 500;
      return res.status(status).json({ success: false, code: err.code || 'error', error: err.message });
    }
  });

  return app;
}

if (require.main === module) {
  const port = process.env.PORT || 3318;
  createApp().listen(port, () => console.log(`shiori-ai-connect listening on ${port} (edition=${EDITION})`));
}

module.exports = { createApp, buildManifest, allTools, tools };
