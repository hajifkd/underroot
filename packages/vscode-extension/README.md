# Underroot VSCode Extension

Underroot adds minimal collaborative TeX editing to VSCode.

Features:

- CRDT-backed sync for TeX project text files
- append-only binary asset synchronization
- project scoping through `underroot.json`
- local compilation compatibility with existing LaTeX tooling

## Development

From the repository root:

```bash
source "$HOME/.nvm/nvm.sh"
npm install
npm run build
```

## Package as VSIX

From the repository root:

```bash
source "$HOME/.nvm/nvm.sh"
npm run package:vsix
```

This writes `underroot-0.2.0.vsix` at the repository root.
