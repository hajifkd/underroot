import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import * as Y from 'yjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataRoot = path.resolve(__dirname, '..', '..', '..', '.underroot-data');
const port = Number(process.env.PORT ?? 3000);

type AssetVersion = {
  version: number;
  sha256: string;
  size: number;
  storedAt: string;
  blobPath: string;
};

type AssetManifest = Record<string, AssetVersion>;

type ProjectState = {
  docs: Map<string, Y.Doc>;
  docFiles: Set<string>;
  sockets: Set<WebSocket>;
  awareness: Map<WebSocket, PresenceMessage>;
};

type PresenceMessage = {
  type: 'presence';
  projectId: string;
  clientId: string;
  name: string;
  filePath?: string;
};

type JoinMessage = {
  type: 'join';
  projectId: string;
  clientId: string;
  name: string;
};

type OpenMessage = {
  type: 'open';
  projectId: string;
  filePath: string;
};

type UpdateMessage = {
  type: 'update';
  projectId: string;
  filePath: string;
  update: string;
};

type ClientMessage = JoinMessage | OpenMessage | UpdateMessage | PresenceMessage;

type ServerMessage =
  | { type: 'snapshot'; projectId: string; filePath: string; update: string }
  | { type: 'update'; projectId: string; filePath: string; update: string }
  | { type: 'presence'; projectId: string; clients: Array<Omit<PresenceMessage, 'type' | 'projectId'>> }
  | { type: 'asset-manifest'; projectId: string; manifest: AssetManifest }
  | { type: 'doc-list'; projectId: string; files: string[] }
  | { type: 'error'; message: string };

const projects = new Map<string, ProjectState>();

await fs.mkdir(dataRoot, { recursive: true });

const app = express();
app.use(express.raw({ limit: '100mb', type: '*/*' }));

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/projects/:projectId/assets/manifest', async (req, res) => {
  const manifest = await loadManifest(req.params.projectId);
  res.json({ projectId: req.params.projectId, manifest });
});

app.get('/api/projects/:projectId/docs', async (req, res) => {
  const files = await loadDocRegistry(req.params.projectId);
  res.json({ projectId: req.params.projectId, files });
});

app.get('/api/projects/:projectId/docs/content', async (req, res) => {
  const filePath = normalizeDocPath(String(req.query.path ?? ''));
  const doc = await loadDoc(req.params.projectId, filePath);
  res.type('text/plain').send(doc.getText('content').toString());
});

app.get('/api/projects/:projectId/assets/content', async (req, res) => {
  const assetPath = normalizeAssetPath(String(req.query.path ?? ''));
  if (!assetPath) {
    res.status(400).json({ error: 'path query parameter is required' });
    return;
  }

  const manifest = await loadManifest(req.params.projectId);
  const entry = manifest[assetPath];
  if (!entry) {
    res.status(404).json({ error: 'asset not found' });
    return;
  }

  const blob = await fs.readFile(path.join(projectDir(req.params.projectId), entry.blobPath));
  res.setHeader('content-type', 'application/octet-stream');
  res.setHeader('x-underroot-sha256', entry.sha256);
  res.setHeader('x-underroot-version', String(entry.version));
  res.send(blob);
});

app.post('/api/projects/:projectId/assets', async (req, res) => {
  const assetPath = normalizeAssetPath(String(req.query.path ?? ''));
  if (!assetPath) {
    res.status(400).json({ error: 'path query parameter is required' });
    return;
  }

  const body = req.body;
  if (!Buffer.isBuffer(body) || body.length === 0) {
    res.status(400).json({ error: 'request body must be binary content' });
    return;
  }

  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  const manifest = await loadManifest(req.params.projectId);
  const current = manifest[assetPath];
  if (current?.sha256 === sha256) {
    res.json({ projectId: req.params.projectId, path: assetPath, version: current.version, unchanged: true });
    return;
  }

  const version = (current?.version ?? 0) + 1;
  const storedAt = new Date().toISOString();
  const blobPath = path.join('blobs', `${sha256}-${version}`);
  const absoluteBlobPath = path.join(projectDir(req.params.projectId), blobPath);

  await fs.mkdir(path.dirname(absoluteBlobPath), { recursive: true });
  await fs.writeFile(absoluteBlobPath, body);

  manifest[assetPath] = {
    version,
    sha256,
    size: body.length,
    storedAt,
    blobPath,
  };
  await saveManifest(req.params.projectId, manifest);
  broadcastAssetManifest(req.params.projectId, manifest);

  res.json({ projectId: req.params.projectId, path: assetPath, version, unchanged: false });
});

const server = app.listen(port, () => {
  console.log(`underroot server listening on http://localhost:${port}`);
});

const wss = new WebSocketServer({ server, path: '/collab' });

wss.on('connection', (socket) => {
  let joinedProjectId: string | undefined;

  socket.on('message', async (raw) => {
    try {
      const message = JSON.parse(String(raw)) as ClientMessage;
      if (message.type === 'join') {
        joinedProjectId = message.projectId;
        const state = getProjectState(message.projectId);
        state.sockets.add(socket);
        state.awareness.set(socket, {
          type: 'presence',
          projectId: message.projectId,
          clientId: message.clientId,
          name: message.name,
        });
        send(socket, {
          type: 'asset-manifest',
          projectId: message.projectId,
          manifest: await loadManifest(message.projectId),
        });
        send(socket, {
          type: 'doc-list',
          projectId: message.projectId,
          files: await loadDocRegistry(message.projectId),
        });
        broadcastPresence(message.projectId);
        return;
      }

      if (!joinedProjectId) {
        send(socket, { type: 'error', message: 'join before sending other messages' });
        return;
      }

      if (message.type === 'open') {
        const doc = await loadDoc(message.projectId, message.filePath);
        const update = Y.encodeStateAsUpdate(doc);
        send(socket, {
          type: 'snapshot',
          projectId: message.projectId,
          filePath: message.filePath,
          update: Buffer.from(update).toString('base64'),
        });
        return;
      }

      if (message.type === 'update') {
        const doc = await loadDoc(message.projectId, message.filePath);
        const update = Buffer.from(message.update, 'base64');
        Y.applyUpdate(doc, update, socket);
        await persistDoc(message.projectId, message.filePath, doc);
        broadcast(message.projectId, {
          type: 'update',
          projectId: message.projectId,
          filePath: message.filePath,
          update: message.update,
        }, socket);
        return;
      }

      if (message.type === 'presence') {
        const state = getProjectState(message.projectId);
        state.awareness.set(socket, message);
        broadcastPresence(message.projectId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      send(socket, { type: 'error', message });
    }
  });

  socket.on('close', () => {
    if (!joinedProjectId) {
      return;
    }
    const state = getProjectState(joinedProjectId);
    state.sockets.delete(socket);
    state.awareness.delete(socket);
    broadcastPresence(joinedProjectId);
  });
});

function getProjectState(projectId: string): ProjectState {
  let state = projects.get(projectId);
  if (!state) {
    state = {
      docs: new Map(),
      docFiles: new Set(),
      sockets: new Set(),
      awareness: new Map(),
    };
    projects.set(projectId, state);
  }
  return state;
}

async function loadDoc(projectId: string, filePath: string): Promise<Y.Doc> {
  const normalizedPath = normalizeDocPath(filePath);
  const state = getProjectState(projectId);
  await rememberDocFile(projectId, normalizedPath);
  const cached = state.docs.get(normalizedPath);
  if (cached) {
    return cached;
  }

  const doc = new Y.Doc();
  const absolutePath = path.join(projectDir(projectId), 'docs', `${encodeURIComponent(normalizedPath)}.bin`);
  try {
    const update = await fs.readFile(absolutePath);
    Y.applyUpdate(doc, update);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  state.docs.set(normalizedPath, doc);
  return doc;
}

async function persistDoc(projectId: string, filePath: string, doc: Y.Doc): Promise<void> {
  const normalizedPath = normalizeDocPath(filePath);
  const absolutePath = path.join(projectDir(projectId), 'docs', `${encodeURIComponent(normalizedPath)}.bin`);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, Buffer.from(Y.encodeStateAsUpdate(doc)));
}

function send(socket: WebSocket, message: ServerMessage): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function broadcast(projectId: string, message: ServerMessage, except?: WebSocket): void {
  for (const socket of getProjectState(projectId).sockets) {
    if (socket !== except) {
      send(socket, message);
    }
  }
}

function broadcastPresence(projectId: string): void {
  const clients = Array.from(getProjectState(projectId).awareness.values()).map((presence) => ({
    clientId: presence.clientId,
    name: presence.name,
    filePath: presence.filePath,
  }));
  broadcast(projectId, { type: 'presence', projectId, clients });
}

function broadcastAssetManifest(projectId: string, manifest: AssetManifest): void {
  broadcast(projectId, { type: 'asset-manifest', projectId, manifest });
}

function broadcastDocList(projectId: string): void {
  const state = getProjectState(projectId);
  broadcast(projectId, { type: 'doc-list', projectId, files: [...state.docFiles].sort() });
}

function projectDir(projectId: string): string {
  return path.join(dataRoot, encodeURIComponent(projectId));
}

function manifestPath(projectId: string): string {
  return path.join(projectDir(projectId), 'asset-manifest.json');
}

async function loadManifest(projectId: string): Promise<AssetManifest> {
  try {
    const raw = await fs.readFile(manifestPath(projectId), 'utf8');
    return JSON.parse(raw) as AssetManifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

async function saveManifest(projectId: string, manifest: AssetManifest): Promise<void> {
  await fs.mkdir(projectDir(projectId), { recursive: true });
  await fs.writeFile(manifestPath(projectId), JSON.stringify(manifest, null, 2));
}

function docRegistryPath(projectId: string): string {
  return path.join(projectDir(projectId), 'doc-files.json');
}

async function loadDocRegistry(projectId: string): Promise<string[]> {
  const state = getProjectState(projectId);
  if (state.docFiles.size > 0) {
    return [...state.docFiles].sort();
  }
  try {
    const raw = await fs.readFile(docRegistryPath(projectId), 'utf8');
    const files = JSON.parse(raw) as string[];
    state.docFiles = new Set(files.map(normalizeDocPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  return [...state.docFiles].sort();
}

async function rememberDocFile(projectId: string, filePath: string): Promise<void> {
  const normalizedPath = normalizeDocPath(filePath);
  const state = getProjectState(projectId);
  await loadDocRegistry(projectId);
  const before = state.docFiles.size;
  state.docFiles.add(normalizedPath);
  if (state.docFiles.size !== before) {
    await fs.mkdir(projectDir(projectId), { recursive: true });
    await fs.writeFile(docRegistryPath(projectId), JSON.stringify([...state.docFiles].sort(), null, 2));
    broadcastDocList(projectId);
  }
}

function normalizeDocPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) {
    throw new Error('filePath is required');
  }
  return normalized;
}

function normalizeAssetPath(filePath: string): string {
  const normalized = normalizeDocPath(filePath);
  if (normalized.includes('..')) {
    throw new Error('parent path segments are not allowed');
  }
  return normalized;
}
