'use strict';
/**
 * Shiori AI Connect — Servio sidecar for Shiori (self-hosted bookmark manager), over its REST API.
 *
 * 2.0.0 is a rewrite (Deep Research round 446, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could add, change and delete bookmarks and create tags with the
 * service account), listened on 0.0.0.0, shipped write tools in the free package, had login / refreshtoken tools for the upstream JWT, and used a bulk PUT body that Shiori does not accept.
 * Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/shioriApi.js — typed paths, final URL re-checked, read routes only, timeouts, size caps, login token kept in memory and never returned;
 *   - core = 17 READ tools (src/tools.js). Shiori's library is shared by all its accounts, so the sidecar is one shared library per Shiori instance. Write tools: shiori-ai-connect-pro.
 * Run: SHIORI_URL=… SHIORI_USERNAME=… SHIORI_PASSWORD=… SERVIO_PUBLIC_URL=https://… SERVIO_USERS_FILE=… node src/index.js   (listens on 127.0.0.1:${PORT:-3380})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/shioriApi');
const { tools } = require('./tools');

const PORT = 3380;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const list = tools(api);
  const servio = createServio({
    slug: 'shiori-ai-connect',
    name: 'Shiori AI Connect',
    version: require('../package.json').version,
    description: 'Shiori bookmark manager (bookmarks, tags, saved readable text, statistics) as read-only Servio tools',
    tools: list,
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Shiori AI Connect' });
}

module.exports = { createApp };
