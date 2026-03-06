# underroot

`underroot` is a minimal collaborative TeX editing stack for VSCode.

It keeps text files in CRDT-backed real-time sync and treats binary files as append-only versioned assets. TeX compilation stays local on each client, so the project remains a normal workspace that still works with Copilot and existing LaTeX tooling.

## Architecture

- `packages/server`: WebSocket + HTTP server
  - text collaboration for project-scoped files
  - binary asset versioning and distribution
  - snapshot persistence under `.underroot-data/`
  - doc registry so late joiners can materialize missing files
- `packages/vscode-extension`: VSCode extension
  - reads `underroot.json` from the project root
  - syncs only files under that project root
  - watches binary assets and uploads new versions
  - downloads newer text and binary files from the shared project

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
  "serverUrl": "ws://localhost:3000/collab",
  "binarySyncUrl": "http://localhost:3000",
  "textGlobs": ["**/*.tex", "**/*.bib", "**/*.sty", "**/*.cls", "**/*.csv"],
  "binaryGlobs": ["**/*.png", "**/*.jpg", "**/*.jpeg", "**/*.pdf", "**/*.zip"],
  "excludeGlobs": ["**/.git/**", "**/node_modules/**", "**/.DS_Store"]
}
```

You do not need to write that file by hand. Use `Underroot: Initialize Project` and the extension will generate it.

## Binary asset model

Binary assets are not edited collaboratively. Instead, each upload creates a new immutable version.

- no delete API
- no in-place mutation API beyond creating the next version
- clients always converge to the latest uploaded binary version

This keeps the model simple while still allowing images, PDFs, and archives to be shared across collaborators.

## Development

Install dependencies:

```bash
source "$HOME/.nvm/nvm.sh"
npm install
```

Build everything:

```bash
source "$HOME/.nvm/nvm.sh"
npm run build
```

Run the server:

```bash
source "$HOME/.nvm/nvm.sh"
npm run start -w @underroot/server
```

The server listens on `http://localhost:3000` and exposes:

- `ws://localhost:3000/collab`
- `GET /api/projects/:projectId/docs`
- `GET /api/projects/:projectId/docs/content?path=...`
- `GET /api/projects/:projectId/assets/manifest`
- `POST /api/projects/:projectId/assets?path=...`
- `GET /api/projects/:projectId/assets/content?path=...`

## VSCode extension

Build the extension:

```bash
source "$HOME/.nvm/nvm.sh"
npm run build -w underroot-vscode
```

Package the extension as a `.vsix`:

```bash
source "$HOME/.nvm/nvm.sh"
npm run package:vsix
```

This writes [underroot-0.1.0.vsix](/home/hfukuda/git/underroot/underroot-0.1.0.vsix) at the repository root.

Install the packaged extension into a normal VSCode instance:

```bash
code --install-extension underroot-0.1.0.vsix
```

Then open the repository root in VSCode and run `Run Underroot Extension`.

Commands:

- `Underroot: Initialize Project`
- `Underroot: Connect to Session`
- `Underroot: Disconnect`

Fallback settings still exist for local development:

- `underroot.serverUrl`
- `underroot.binarySyncUrl`

## Current scope

Implemented:

- real-time CRDT sync for TeX-related text files
- late-join file materialization from the server
- project scoping through `underroot.json`
- append-only binary versioning
- binary upload/download from the VSCode client
- local persistence on the server

Not implemented yet:

- authentication
- conflict UX for simultaneous binary uploads
- editor decorations for remote cursors
- project discovery and invitations
- history browser / time travel
