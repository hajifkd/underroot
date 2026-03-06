# underroot

`underroot` is a collaborative TeX editing stack for VSCode.

It keeps text files in CRDT-backed real-time sync, treats binary files as append-only versioned assets, and keeps TeX compilation local on each client so the project remains a normal workspace for Copilot and existing LaTeX tooling.

## Architecture

- `packages/server`: collaboration server
  - WebSocket sync for text files
  - HTTP APIs for assets, members, and tokens
  - audit log for project events
  - pluggable auth metadata store: `sqlite` or `postgres`
- `packages/vscode-extension`: VSCode extension
  - project-scoped sync via `underroot.json`
  - optional Basic or Bearer auth headers for reverse proxies and direct server auth
- `nginx` in front of the server for production-style auth
  - Basic auth today
  - can be swapped for OIDC-aware forward auth later

## Project model

A project is any workspace folder that contains `underroot.json`.

When the extension sees that file, it:

- connects automatically to the configured server
- scopes sync to that folder only
- syncs only files matching `textGlobs` and `binaryGlobs`
- ignores paths matching `excludeGlobs`

Example `underroot.json`:

```json
{
  "projectId": "paper-1",
  "serverUrl": "ws://localhost:8080/collab",
  "binarySyncUrl": "http://localhost:8080",
  "authMode": "none",
  "textGlobs": ["**/*.tex", "**/*.bib", "**/*.sty", "**/*.cls", "**/*.csv"],
  "binaryGlobs": ["**/*.png", "**/*.jpg", "**/*.jpeg", "**/*.pdf", "**/*.zip"],
  "excludeGlobs": ["**/.git/**", "**/node_modules/**", "**/.DS_Store"]
}
```

Use `Underroot: Initialize Project` to generate it.

## Auth model

Underroot separates authentication from authorization.

Authentication modes:

- `none`: local development only
- `trusted-header`: trust the reverse proxy's `X-Forwarded-User` style headers
- `bearer`: use server-issued project tokens directly
- `hybrid`: accept either trusted headers or bearer tokens

Authorization model:

- first authenticated actor to touch a new project becomes `owner`
- owners can add project members by external identity
- owners can mint bearer tokens for collaborators
- all text and asset operations are project-scoped and audited

The server persists:

- `actors`
- `projects`
- `project_memberships`
- `project_tokens`
- `audit_events`

## DB backends

The auth metadata store is selected with `UNDERROOT_DB_BACKEND`.

Supported today:

- `sqlite`
- `postgres`

Environment variables:

- `UNDERROOT_DB_BACKEND=sqlite|postgres`
- `UNDERROOT_SQLITE_PATH=/path/to/underroot.db`
- `UNDERROOT_POSTGRES_URL=postgres://...`

The code is structured so a MySQL adapter can be added later without changing the server surface.

## Local development

Install dependencies:

```bash
source "$HOME/.nvm/nvm.sh"
npm install
```

Type-check:

```bash
source "$HOME/.nvm/nvm.sh"
npm run check
```

Build everything:

```bash
source "$HOME/.nvm/nvm.sh"
npm run build
```

Run the server directly:

```bash
source "$HOME/.nvm/nvm.sh"
UNDERROOT_AUTH_MODE=none npm run start -w @underroot/server
```

## Docker + nginx

Development deployment uses SQLite and nginx Basic auth.

1. Create Basic auth credentials:

```bash
htpasswd -nbB alice correct-horse-battery-staple > deploy/nginx/.htpasswd
```

2. Start the stack:

```bash
docker compose up --build
```

3. Point VSCode at nginx:

- `serverUrl`: `ws://localhost:8080/collab`
- `binarySyncUrl`: `http://localhost:8080`

4. In VSCode run:

- `Underroot: Set Basic Credentials`

This stores the password in VSCode Secret Storage and sends `Authorization: Basic ...` on HTTP and WebSocket requests. nginx authenticates the request and forwards `X-Forwarded-User` to the server.

## Project membership APIs

After a project owner connects, they can authorize collaborators.

Add a collaborator for trusted-header auth:

```bash
curl -u alice:correct-horse-battery-staple \
  -X POST http://localhost:8080/api/projects/paper-1/members \
  -H 'content-type: application/json' \
  -d '{"authSource":"trusted-header","externalId":"bob","displayName":"bob","role":"editor"}'
```

Mint a bearer token for a collaborator:

```bash
curl -u alice:correct-horse-battery-staple \
  -X POST http://localhost:8080/api/projects/paper-1/tokens \
  -H 'content-type: application/json' \
  -d '{"label":"carol-laptop","displayName":"carol","role":"editor","expiresInDays":30}'
```

Inspect the current actor and role:

```bash
curl -u alice:correct-horse-battery-staple \
  http://localhost:8080/api/projects/paper-1/me
```

## VSCode extension

Development host:

```bash
source "$HOME/.nvm/nvm.sh"
npm run build -w underroot-vscode
```

Commands:

- `Underroot: Initialize Project`
- `Underroot: Set Basic Credentials`
- `Underroot: Set Access Token`
- `Underroot: Clear Stored Auth`
- `Underroot: Connect to Session`
- `Underroot: Disconnect`

Connection and auth settings live in `underroot.json`.

Package the extension as a `.vsix`:

```bash
source "$HOME/.nvm/nvm.sh"
npm run package:vsix
```

Install it into a normal VSCode instance:

```bash
code --install-extension underroot-0.1.1.vsix
```

## Current scope

Implemented:

- real-time CRDT sync for TeX-related text files
- late-join file materialization from the server
- per-local-copy shadow state for external file merge safety
- 3-way merge for external disk edits when the shadow copy is a valid ancestor
- `.bak` backup plus user choice when external edits cannot be merged automatically
- project scoping through `underroot.json`
- append-only binary versioning
- trusted-header auth for reverse proxy deployments
- server-issued bearer tokens
- persisted actors, memberships, and audit events
- SQLite and Postgres metadata backends
- Docker + nginx development deployment

Not implemented yet:

- OIDC direct integration
- remote cursor decorations
- delete and rename synchronization
- token revocation UI
- detailed audit log viewer
