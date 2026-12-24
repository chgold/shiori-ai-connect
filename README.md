# Shiori AI Connect (2.0.0)

Servio sidecar that lets an AI agent (goldnat, Claude, ChatGPT ...) **read** a self-hosted [Shiori](https://github.com/go-shiori/shiori) bookmark manager through its REST API.
Free core = **17 read-only tools** (`shiori.*`): bookmark lists (paged, keyword and tag filters), search, recent, one bookmark, "is this URL already saved", counts, untagged bookmarks, top sites, library statistics, the saved readable text of a bookmark, tags, tags of a bookmark and the server version / health.
Adding, editing, deleting, tagging, archiving and every account / system change belong to the Pro package (`shiori-ai-connect-pro`, user confirmation needed there).

## Security
- Inbound: OAuth 2 + PKCE and a scope check (servio-sidecar-kit 1.2.0), per-user rate limit, binds `127.0.0.1` (put a TLS reverse proxy in front).
- Upstream: the user name + password of a **plain, non-owner Shiori account**. The JWT lives in memory only and is never returned (the 1.x `login` / `refreshtoken` tools are gone). Account list and system info are admin-only in Shiori and are never called.
- **Shiori keeps one shared library per instance**: every account, admin or not, lists and reads every bookmark (verified live on 1.8.0). The service account therefore sees the whole library; use one sidecar per Shiori instance and do not keep bookmarks there that an agent user must not see.
- Bookmark URLs are returned without credentials and with secret-looking query values masked. No tool takes a URL to fetch: `checkBookmarkExists` only compares.
- Saved text is returned as plain text (scripts and styles removed), capped.

## Run
```
SHIORI_URL=http://127.0.0.1:8080 SHIORI_USERNAME=reader SHIORI_PASSWORD=... SERVIO_PUBLIC_URL=https://your-host/sidecars/shiori-ai-connect SERVIO_USERS_FILE=users.json node src/index.js
```
`npm test` runs the unit tests against a fake Shiori.
