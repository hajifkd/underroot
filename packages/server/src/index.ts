import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import * as Y from 'yjs';

import { createAuthStore, type Actor, type AuthStore, type Role } from './store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataRoot = path.resolve(__dirname, '..', '..', '..', '.underroot-data');
const port = Number(process.env.PORT ?? 3000);
const authMode = (process.env.UNDERROOT_AUTH_MODE ?? 'none') as AuthMode;
const trustedHeaderUser = process.env.UNDERROOT_TRUSTED_HEADER_USER ?? 'x-forwarded-user';
const trustedHeaderName = process.env.UNDERROOT_TRUSTED_HEADER_NAME ?? 'x-forwarded-name';
const trustedHeaderEmail = process.env.UNDERROOT_TRUSTED_HEADER_EMAIL ?? 'x-forwarded-email';
const autoCreateProjects = process.env.UNDERROOT_AUTO_CREATE_PROJECTS !== 'false';

type AuthMode = 'none' | 'trusted-header' | 'bearer' | 'hybrid';
type AuthContext = {
  actor: Actor;
  viaToken: boolean;
  tokenProjectId?: string;
  tokenRole?: Role;
};
type AccessContext = {
  actor: Actor;
  role: Role;
};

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

type AuthedRequest = Request & {
  auth?: AuthContext;
  access?: AccessContext;
};

const projects = new Map<string, ProjectState>();

await fs.mkdir(dataRoot, { recursive: true });
const authStore = await createAuthStore(dataRoot);

const app = express();
app.use(express.json());

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, authMode, dbBackend: authStore.backend });
});

app.get('/api/projects/:projectId/me', withProjectAccess(), (req, res) => {
  const authedReq = req as AuthedRequest;
  const projectId = readInput(req.params.projectId);
  res.json({
    projectId,
    actor: authedReq.access?.actor,
    role: authedReq.access?.role,
  });
});

app.get('/api/projects/:projectId/members', withProjectAccess(), async (req, res) => {
  const projectId = readInput(req.params.projectId);
  const members = await authStore.listMembers(projectId);
  res.json({ projectId, members });
});

app.post('/api/projects/:projectId/members', withProjectAccess('owner'), async (req, res) => {
  const projectId = readInput(req.params.projectId);
  const authSource = String(req.body?.authSource ?? 'trusted-header');
  const externalId = String(req.body?.externalId ?? '').trim();
  const displayName = String(req.body?.displayName ?? externalId).trim();
  const email = req.body?.email ? String(req.body.email) : null;
  const role = normalizeRole(req.body?.role);
  if (!externalId || !displayName) {
    res.status(400).json({ error: 'externalId and displayName are required' });
    return;
  }

  const actor = await authStore.upsertActor({ authSource, externalId, displayName, email });
  await authStore.upsertMembership(projectId, actor.id, role, now());
  await insertAuditEvent(projectId, actor.id, 'membership.granted', undefined, {
    grantedByActorId: (req as AuthedRequest).access?.actor.id,
    role,
  });
  res.status(201).json({
    projectId,
    member: {
      ...actor,
      role,
    },
  });
});

app.post('/api/projects/:projectId/tokens', withProjectAccess('owner'), async (req, res) => {
  const projectId = readInput(req.params.projectId);
  const label = String(req.body?.label ?? 'collaborator').trim();
  const displayName = String(req.body?.displayName ?? label).trim();
  const role = normalizeRole(req.body?.role);
  const expiresInDays = req.body?.expiresInDays ? Number(req.body.expiresInDays) : null;
  if (!label || !displayName) {
    res.status(400).json({ error: 'label and displayName are required' });
    return;
  }

  const tokenId = crypto.randomUUID();
  const plaintext = crypto.randomBytes(24).toString('base64url');
  const tokenHash = sha256(plaintext);
  const expiresAt = Number.isFinite(expiresInDays) && expiresInDays && expiresInDays > 0
    ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString()
    : null;
  const actor = await authStore.upsertActor({
    authSource: 'project-token',
    externalId: `${projectId}:${tokenId}`,
    displayName,
    email: null,
  });

  await authStore.insertProjectToken({
    tokenId,
    projectId,
    actorId: actor.id,
    role,
    label,
    tokenHash,
    createdAt: now(),
    expiresAt,
  });
  await authStore.upsertMembership(projectId, actor.id, role, now());
  await insertAuditEvent(projectId, actor.id, 'token.issued', undefined, {
    issuedByActorId: (req as AuthedRequest).access?.actor.id,
    label,
    role,
    expiresAt,
  });

  res.status(201).json({
    projectId,
    token: plaintext,
    label,
    displayName,
    role,
    expiresAt,
  });
});

app.get('/api/projects/:projectId/docs', withProjectAccess(), async (req, res) => {
  const projectId = readInput(req.params.projectId);
  const files = await loadDocRegistry(projectId);
  res.json({ projectId, files });
});

app.get('/api/projects/:projectId/docs/content', withProjectAccess(), async (req, res) => {
  const projectId = readInput(req.params.projectId);
  const filePath = normalizeDocPath(readInput(req.query.path));
  const doc = await loadDoc(projectId, filePath);
  res.type('text/plain').send(doc.getText('content').toString());
});

app.get('/api/projects/:projectId/assets/manifest', withProjectAccess(), async (req, res) => {
  const projectId = readInput(req.params.projectId);
  const manifest = await loadManifest(projectId);
  res.json({ projectId, manifest });
});

app.get('/api/projects/:projectId/assets/content', withProjectAccess(), async (req, res) => {
  const projectId = readInput(req.params.projectId);
  const assetPath = normalizeAssetPath(readInput(req.query.path));
  const manifest = await loadManifest(projectId);
  const entry = manifest[assetPath];
  if (!entry) {
    res.status(404).json({ error: 'asset not found' });
    return;
  }

  const blob = await fs.readFile(path.join(projectDir(projectId), entry.blobPath));
  res.setHeader('content-type', 'application/octet-stream');
  res.setHeader('x-underroot-sha256', entry.sha256);
  res.setHeader('x-underroot-version', String(entry.version));
  res.send(blob);
});

app.post('/api/projects/:projectId/assets', withProjectAccess(), express.raw({ limit: '100mb', type: '*/*' }), async (req, res) => {
  const projectId = readInput(req.params.projectId);
  const assetPath = normalizeAssetPath(readInput(req.query.path));
  const body = req.body;
  if (!Buffer.isBuffer(body) || body.length === 0) {
    res.status(400).json({ error: 'request body must be binary content' });
    return;
  }

  const sha256Value = sha256(body);
  const manifest = await loadManifest(projectId);
  const current = manifest[assetPath];
  if (current?.sha256 === sha256Value) {
    res.json({ projectId: req.params.projectId, path: assetPath, version: current.version, unchanged: true });
    return;
  }

  const version = (current?.version ?? 0) + 1;
  const storedAt = now();
  const blobPath = path.join('blobs', `${sha256Value}-${version}`);
  const absoluteBlobPath = path.join(projectDir(projectId), blobPath);

  await fs.mkdir(path.dirname(absoluteBlobPath), { recursive: true });
  await fs.writeFile(absoluteBlobPath, body);

  manifest[assetPath] = {
    version,
    sha256: sha256Value,
    size: body.length,
    storedAt,
    blobPath,
  };
  await saveManifest(projectId, manifest);
  broadcastAssetManifest(projectId, manifest);
  await insertAuditEvent(projectId, (req as AuthedRequest).access?.actor.id ?? null, 'asset.updated', assetPath, {
    version,
    size: body.length,
  });

  res.json({ projectId, path: assetPath, version, unchanged: false });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message = error instanceof Error ? error.message : 'unknown error';
  res.status(500).json({ error: message });
});

const server = app.listen(port, () => {
  console.log(`underroot server listening on http://localhost:${port}`);
});

const wss = new WebSocketServer({ server, path: '/collab' });

wss.on('connection', (socket, request) => {
  void handleSocketConnection(socket, request.headers as Record<string, string | string[] | undefined>);
});

async function handleSocketConnection(socket: WebSocket, headers: Record<string, string | string[] | undefined>): Promise<void> {
  let auth: AuthContext;
  try {
    auth = await authenticateRequestHeaders(headers);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unauthorized';
    socket.send(JSON.stringify({ type: 'error', message }));
    socket.close(4401, message);
    return;
  }

  let joinedProjectId: string | undefined;
  let joinedAccess: AccessContext | undefined;

  socket.on('message', async (raw) => {
    try {
      const message = JSON.parse(String(raw)) as ClientMessage;
      if (message.type === 'join') {
        joinedProjectId = message.projectId;
        joinedAccess = await authorizeProjectAccess(message.projectId, auth, true);
        const state = getProjectState(message.projectId);
        state.sockets.add(socket);
        state.awareness.set(socket, {
          type: 'presence',
          projectId: message.projectId,
          clientId: message.clientId,
          name: joinedAccess.actor.displayName,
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
        await insertAuditEvent(message.projectId, joinedAccess.actor.id, 'session.joined', undefined, {
          clientId: message.clientId,
        });
        broadcastPresence(message.projectId);
        return;
      }

      if (!joinedProjectId || !joinedAccess) {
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
        await insertAuditEvent(message.projectId, joinedAccess.actor.id, 'doc.updated', message.filePath, {
          bytes: update.byteLength,
        });
        return;
      }

      if (message.type === 'presence') {
        const state = getProjectState(message.projectId);
        state.awareness.set(socket, {
          type: 'presence',
          projectId: message.projectId,
          clientId: message.clientId,
          name: joinedAccess.actor.displayName,
          filePath: message.filePath,
        });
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
    if (joinedAccess) {
      void insertAuditEvent(joinedProjectId, joinedAccess.actor.id, 'session.left', undefined, {});
    }
    broadcastPresence(joinedProjectId);
  });
}

function withProjectAccess(requiredRole?: Role) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const authedReq = req as AuthedRequest;
      authedReq.auth = await authenticateRequestHeaders(req.headers as Record<string, string | string[] | undefined>);
      authedReq.access = await authorizeProjectAccess(readInput(req.params.projectId), authedReq.auth, req.method !== 'GET');
      if (requiredRole && authedReq.access.role !== requiredRole) {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
      next();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unauthorized';
      const status = message === 'forbidden' ? 403 : 401;
      res.status(status).json({ error: message });
    }
  };
}

async function authenticateRequestHeaders(headers: Record<string, string | string[] | undefined>): Promise<AuthContext> {
  const authorization = readHeader(headers, 'authorization');
  if ((authMode === 'bearer' || authMode === 'hybrid') && authorization?.startsWith('Bearer ')) {
    return authenticateBearerToken(authorization.slice('Bearer '.length));
  }

  if (authMode === 'trusted-header' || authMode === 'hybrid') {
    const externalId = readHeader(headers, trustedHeaderUser);
    if (!externalId) {
      throw new Error('missing trusted identity header');
    }
    const displayName = readHeader(headers, trustedHeaderName) ?? externalId;
    const email = readHeader(headers, trustedHeaderEmail) ?? null;
    return {
      actor: await authStore.upsertActor({ authSource: 'trusted-header', externalId, displayName, email }),
      viaToken: false,
    };
  }

  if (authMode === 'none') {
    return {
      actor: await authStore.upsertActor({ authSource: 'none', externalId: 'anonymous', displayName: 'anonymous', email: null }),
      viaToken: false,
    };
  }

  throw new Error('unauthorized');
}

async function authenticateBearerToken(token: string): Promise<AuthContext> {
  const tokenHash = sha256(token);
  const record = await authStore.findTokenByHash(tokenHash, now());
  if (!record) {
    throw new Error('invalid bearer token');
  }
  await authStore.touchTokenUse(tokenHash, now());
  return {
    actor: record.actor,
    viaToken: true,
    tokenProjectId: record.projectId,
    tokenRole: record.role,
  };
}

async function authorizeProjectAccess(projectId: string, auth: AuthContext, createIfMissing: boolean): Promise<AccessContext> {
  const projectExists = await authStore.projectExists(projectId);
  if (!projectExists) {
    if (!autoCreateProjects || !createIfMissing) {
      throw new Error('forbidden');
    }
    await authStore.createProject(projectId, auth.actor.id, now());
    await authStore.upsertMembership(projectId, auth.actor.id, 'owner', now());
    await insertAuditEvent(projectId, auth.actor.id, 'project.created', undefined, {});
  }

  if (authMode === 'none') {
    return { actor: auth.actor, role: (await authStore.membershipRole(projectId, auth.actor.id)) ?? 'owner' };
  }

  if (auth.viaToken) {
    if (auth.tokenProjectId !== projectId || !auth.tokenRole) {
      throw new Error('forbidden');
    }
    return { actor: auth.actor, role: auth.tokenRole };
  }

  const role = await authStore.membershipRole(projectId, auth.actor.id);
  if (!role) {
    throw new Error('forbidden');
  }
  return { actor: auth.actor, role };
}

async function insertAuditEvent(projectId: string | null, actorId: number | null, eventType: string, filePath: string | undefined, detail: unknown): Promise<void> {
  await authStore.insertAuditEvent({ projectId, actorId, eventType, filePath, detail }, now());
}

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
  if (!normalized || normalized.includes('..')) {
    throw new Error('filePath is required');
  }
  return normalized;
}

function normalizeAssetPath(filePath: string): string {
  return normalizeDocPath(filePath);
}

function readHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function readInput(value: unknown): string {
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0] : '';
  }
  return typeof value === 'string' ? value : '';
}

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function now(): string {
  return new Date().toISOString();
}

function normalizeRole(value: unknown): Role {
  return value === 'owner' ? 'owner' : 'editor';
}
