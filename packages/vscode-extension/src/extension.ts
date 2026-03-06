import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { diff3Merge } from 'node-diff3';
import * as vscode from 'vscode';
import WebSocket from 'ws';
import * as Y from 'yjs';

type AssetVersion = {
  version: number;
  sha256: string;
  size: number;
  storedAt: string;
  blobPath: string;
};

type AssetManifest = Record<string, AssetVersion>;

type DocDescriptor = {
  filePath: string;
  revision: number;
  contentHash: string;
};

type ShadowMetadata = {
  serverOrigin: string;
  projectUid: string;
  relativePath: string;
  absolutePath: string;
  baseRevision: number;
  baseHash: string;
};

type UnderrootConfig = {
  projectId: string;
  serverUrl: string;
  binarySyncUrl: string;
  authMode: 'none' | 'basic' | 'bearer';
  authUsername?: string;
  textGlobs?: string[];
  binaryGlobs?: string[];
  excludeGlobs?: string[];
};

type ServerMessage =
  | { type: 'snapshot'; projectId: string; projectUid: string; filePath: string; revision: number; contentHash: string; update: string }
  | { type: 'update'; projectId: string; projectUid: string; filePath: string; revision: number; contentHash: string; update: string }
  | { type: 'doc-meta'; projectId: string; projectUid: string; filePath: string; revision: number; contentHash: string }
  | { type: 'presence'; projectId: string; clients: Array<{ clientId: string; name: string; filePath?: string }> }
  | { type: 'asset-manifest'; projectId: string; manifest: AssetManifest }
  | { type: 'doc-list'; projectId: string; projectUid: string; files: DocDescriptor[] }
  | { type: 'error'; message: string };

type ClientMessage =
  | { type: 'join'; projectId: string; clientId: string; name: string }
  | { type: 'open'; projectId: string; filePath: string }
  | { type: 'update'; projectId: string; filePath: string; update: string }
  | { type: 'presence'; projectId: string; clientId: string; name: string; filePath?: string };

type LoadedProject = {
  workspaceFolder: vscode.WorkspaceFolder;
  config: UnderrootConfig;
};

type ShadowRecord = {
  metadata: ShadowMetadata;
  text: string;
};

const REMOTE_ORIGIN = Symbol('underroot-remote');
const EXTERNAL_MERGE_ORIGIN = Symbol('underroot-external-merge');
const UNDERROOT_CONFIG = 'underroot.json';
const DEFAULT_TEXT_GLOBS = ['**/*.tex', '**/*.bib', '**/*.sty', '**/*.cls', '**/*.csv'];
const DEFAULT_BINARY_GLOBS = ['**/*.png', '**/*.jpg', '**/*.jpeg', '**/*.pdf', '**/*.zip'];
const DEFAULT_EXCLUDE_GLOBS = ['**/.git/**', '**/node_modules/**', '**/.DS_Store'];

class SharedTextDocument {
  private readonly ydoc = new Y.Doc();
  private readonly ytext = this.ydoc.getText('content');
  private suppressLocalChanges = false;
  private initialized = false;
  private applyingDocumentText = false;
  private projectUid: string | undefined;
  private revision = 0;
  private contentHash = hashText('');

  constructor(
    private readonly connection: UnderrootConnection,
    readonly document: vscode.TextDocument,
  ) {
    this.ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE_ORIGIN) {
        return;
      }
      this.connection.send({
        type: 'update',
        projectId: this.connection.projectId,
        filePath: this.relativePath,
        update: Buffer.from(update).toString('base64'),
      });
    });

    this.ytext.observe((_event, transaction) => {
      if (this.suppressLocalChanges || transaction.origin === REMOTE_ORIGIN) {
        return;
      }
      if (this.ytext.toString() === this.document.getText()) {
        return;
      }
      void this.materializeCurrentText();
    });
  }

  get relativePath(): string {
    return this.connection.relativePathForUri(this.document.uri);
  }

  get absolutePath(): string {
    return this.document.uri.fsPath;
  }

  get currentText(): string {
    return this.ytext.toString();
  }

  get currentProjectUid(): string | undefined {
    return this.projectUid;
  }

  get currentRevision(): number {
    return this.revision;
  }

  get currentContentHash(): string {
    return this.contentHash;
  }

  get hasConsistentServerState(): boolean {
    return !!this.projectUid && this.contentHash === hashText(this.currentText);
  }

  open(): void {
    this.connection.send({
      type: 'open',
      projectId: this.connection.projectId,
      filePath: this.relativePath,
    });
  }

  applySnapshot(projectUid: string, revision: number, contentHash: string, update: Uint8Array): void {
    Y.applyUpdate(this.ydoc, update, REMOTE_ORIGIN);
    if (!this.initialized && this.ytext.length === 0 && this.document.getText().length > 0) {
      this.ydoc.transact(() => {
        this.ytext.insert(0, this.document.getText());
      }, this);
    }
    this.initialized = true;
    this.updateServerMetadata(projectUid, revision, contentHash);
  }

  applyRemoteUpdate(projectUid: string, revision: number, contentHash: string, update: Uint8Array): void {
    Y.applyUpdate(this.ydoc, update, REMOTE_ORIGIN);
    this.updateServerMetadata(projectUid, revision, contentHash);
    void this.materializeCurrentText();
  }

  updateServerMetadata(projectUid: string, revision: number, contentHash: string): void {
    this.projectUid = projectUid;
    this.revision = revision;
    this.contentHash = contentHash;
    void this.connection.syncShadowForShared(this);
  }

  applyLocalChange(event: vscode.TextDocumentChangeEvent): void {
    if (this.suppressLocalChanges) {
      return;
    }
    this.ydoc.transact(() => {
      for (const change of [...event.contentChanges].reverse()) {
        const start = this.document.offsetAt(change.range.start);
        const end = this.document.offsetAt(change.range.end);
        if (end > start) {
          this.ytext.delete(start, end - start);
        }
        if (change.text) {
          this.ytext.insert(start, change.text);
        }
      }
    }, this);
  }

  async materializeCurrentText(): Promise<void> {
    const content = this.currentText;
    if (content === this.document.getText()) {
      return;
    }

    this.suppressLocalChanges = true;
    this.applyingDocumentText = true;
    try {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        this.document.uri,
        new vscode.Range(this.document.positionAt(0), this.document.positionAt(this.document.getText().length)),
        content,
      );
      await vscode.workspace.applyEdit(edit);
      await this.document.save();
    } finally {
      this.applyingDocumentText = false;
      this.suppressLocalChanges = false;
    }
  }

  async overwriteWithText(text: string, origin: unknown): Promise<void> {
    this.ydoc.transact(() => {
      const existing = this.ytext.toString();
      if (existing.length > 0) {
        this.ytext.delete(0, existing.length);
      }
      if (text.length > 0) {
        this.ytext.insert(0, text);
      }
    }, origin);
    if (text !== this.document.getText()) {
      await this.materializeCurrentText();
    }
  }

  isApplyingManagedDocumentText(): boolean {
    return this.applyingDocumentText;
  }
}

class UnderrootConnection implements vscode.Disposable {
  readonly clientId = crypto.randomUUID();
  readonly clientName = process.env.USER ?? process.env.USERNAME ?? 'anonymous';
  readonly projectId: string;

  private socket: WebSocket | undefined;
  private readonly docs = new Map<string, SharedTextDocument>();
  private readonly docsByRelativePath = new Map<string, SharedTextDocument>();
  private readonly docDescriptors = new Map<string, DocDescriptor>();
  private readonly externalMergeLocks = new Set<string>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly output = vscode.window.createOutputChannel('Underroot');
  private readonly presence = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  private readonly shadowRootUri: vscode.Uri;
  private binaryManifest: AssetManifest = {};
  private readonly binaryWatchers: vscode.FileSystemWatcher[] = [];
  private readonly textWatchers: vscode.FileSystemWatcher[] = [];
  private hasShownAuthFailure = false;
  private projectUid: string | undefined;

  constructor(
    readonly context: vscode.ExtensionContext,
    readonly workspaceFolder: vscode.WorkspaceFolder,
    readonly config: UnderrootConfig,
  ) {
    this.projectId = config.projectId;
    this.shadowRootUri = context.storageUri ?? vscode.Uri.joinPath(context.globalStorageUri, hashText(workspaceFolder.uri.fsPath));
    this.presence.text = 'Underroot: offline';
    this.presence.show();
    this.disposables.push(this.output, this.presence);
    this.disposables.push(vscode.workspace.onDidChangeTextDocument((event) => this.onDidChangeTextDocument(event)));
    this.disposables.push(vscode.window.onDidChangeActiveTextEditor((editor) => this.updatePresence(editor?.document)));
  }

  async connect(): Promise<void> {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      return;
    }

    let headers: Record<string, string>;
    try {
      headers = await this.authHeaders();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.presence.text = 'Underroot: auth failed';
      void vscode.window.showErrorMessage(`Underroot authentication failed: ${message}`);
      throw error;
    }

    this.hasShownAuthFailure = false;
    await fs.mkdir(this.shadowRootUri.fsPath, { recursive: true });
    this.socket = new WebSocket(this.serverUrl, { headers });

    this.socket.on('open', async () => {
      this.log(`connected to ${this.serverUrl}`);
      this.send({
        type: 'join',
        projectId: this.projectId,
        clientId: this.clientId,
        name: this.clientName,
      });
      this.presence.text = `Underroot: ${this.projectId}`;
      await this.setupTextWatchers();
      await this.setupBinaryWatchers();
      await this.seedLocalTextDocuments();
      await this.syncBinaryAssets();
      this.updatePresence(vscode.window.activeTextEditor?.document);
    });

    this.socket.on('message', async (raw) => {
      try {
        const message = JSON.parse(String(raw)) as ServerMessage;
        await this.onMessage(message);
      } catch (error) {
        this.log(`failed to handle message: ${String(error)}`);
      }
    });

    this.socket.on('close', () => {
      this.presence.text = 'Underroot: disconnected';
      this.log('disconnected');
      if (this.hasShownAuthFailure) {
        return;
      }
    });

    this.socket.on('error', (error) => {
      this.log(`socket error: ${String(error)}`);
      void vscode.window.showErrorMessage(`Underroot connection failed: ${String(error)}`);
    });
  }

  get serverUrl(): string {
    return this.config.serverUrl;
  }

  get binarySyncUrl(): string {
    return this.config.binarySyncUrl;
  }

  get authMode(): 'none' | 'basic' | 'bearer' {
    return this.config.authMode;
  }

  send(message: ClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  disconnect(): void {
    this.socket?.close();
    this.socket = undefined;
    this.presence.text = 'Underroot: disconnected';
  }

  dispose(): void {
    for (const watcher of [...this.binaryWatchers, ...this.textWatchers]) {
      watcher.dispose();
    }
    this.disconnect();
    vscode.Disposable.from(...this.disposables).dispose();
  }

  relativePathForUri(uri: vscode.Uri): string {
    return path.relative(this.workspaceFolder.uri.fsPath, uri.fsPath).replace(/\\/g, '/');
  }

  async registerDocument(document: vscode.TextDocument, reopen = false): Promise<void> {
    if (!this.shouldSyncTextDocument(document)) {
      return;
    }
    const key = document.uri.toString();
    let shared = this.docs.get(key);
    if (!shared) {
      shared = new SharedTextDocument(this, document);
      this.docs.set(key, shared);
      this.docsByRelativePath.set(shared.relativePath, shared);
      const descriptor = this.docDescriptors.get(shared.relativePath);
      if (descriptor && this.projectUid) {
        shared.updateServerMetadata(this.projectUid, descriptor.revision, descriptor.contentHash);
      }
    }
    if (reopen && this.socket?.readyState === WebSocket.OPEN) {
      shared.open();
    }
  }

  async syncShadowForShared(shared: SharedTextDocument): Promise<void> {
    if (!shared.currentProjectUid) {
      return;
    }
    const text = shared.currentText;
    if (hashText(text) !== shared.currentContentHash) {
      return;
    }
    const metadata: ShadowMetadata = {
      serverOrigin: this.binarySyncUrl,
      projectUid: shared.currentProjectUid,
      relativePath: shared.relativePath,
      absolutePath: shared.absolutePath,
      baseRevision: shared.currentRevision,
      baseHash: shared.currentContentHash,
    };
    await this.writeShadowRecord(shared.absolutePath, { metadata, text });
  }

  private shouldSyncTextDocument(document: vscode.TextDocument): boolean {
    if (document.uri.scheme !== 'file' || document.isUntitled) {
      return false;
    }
    if (vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() !== this.workspaceFolder.uri.toString()) {
      return false;
    }
    const rel = this.relativePathForUri(document.uri);
    return matchesProjectScopes(rel, this.textGlobs, this.excludeGlobs);
  }

  private async seedLocalTextDocuments(): Promise<void> {
    for (const pattern of this.textGlobs) {
      const files = await vscode.workspace.findFiles(
        new vscode.RelativePattern(this.workspaceFolder, pattern),
        buildExcludeGlob(this.excludeGlobs),
      );
      for (const file of files) {
        const document = await vscode.workspace.openTextDocument(file);
        await this.registerDocument(document, true);
      }
    }
  }

  private async materializeRemoteTextFiles(): Promise<void> {
    for (const descriptor of this.docDescriptors.values()) {
      if (!matchesProjectScopes(descriptor.filePath, this.textGlobs, this.excludeGlobs)) {
        continue;
      }
      const uri = vscode.Uri.joinPath(this.workspaceFolder.uri, descriptor.filePath);
      try {
        await fs.access(uri.fsPath);
      } catch {
        await fs.mkdir(path.dirname(uri.fsPath), { recursive: true });
        const response = await this.authorizedFetch(`${this.binarySyncUrl}/api/projects/${encodeURIComponent(this.projectId)}/docs/content?path=${encodeURIComponent(descriptor.filePath)}`);
        if (!response.ok) {
          this.log(`failed to download text file ${descriptor.filePath}: ${response.status}`);
          continue;
        }
        await fs.writeFile(uri.fsPath, await response.text(), 'utf8');
      }
      const document = await vscode.workspace.openTextDocument(uri);
      await this.registerDocument(document, true);
    }
  }

  private async onMessage(message: ServerMessage): Promise<void> {
    if (message.type === 'snapshot') {
      this.projectUid = message.projectUid;
      this.docDescriptors.set(message.filePath, { filePath: message.filePath, revision: message.revision, contentHash: message.contentHash });
      const shared = this.findSharedDocumentByRelativePath(message.filePath);
      if (!shared) {
        return;
      }
      shared.applySnapshot(message.projectUid, message.revision, message.contentHash, Buffer.from(message.update, 'base64'));
      return;
    }

    if (message.type === 'update') {
      this.projectUid = message.projectUid;
      this.docDescriptors.set(message.filePath, { filePath: message.filePath, revision: message.revision, contentHash: message.contentHash });
      const shared = this.findSharedDocumentByRelativePath(message.filePath);
      if (!shared) {
        return;
      }
      shared.applyRemoteUpdate(message.projectUid, message.revision, message.contentHash, Buffer.from(message.update, 'base64'));
      return;
    }

    if (message.type === 'doc-meta') {
      this.projectUid = message.projectUid;
      this.docDescriptors.set(message.filePath, { filePath: message.filePath, revision: message.revision, contentHash: message.contentHash });
      const shared = this.findSharedDocumentByRelativePath(message.filePath);
      if (shared) {
        shared.updateServerMetadata(message.projectUid, message.revision, message.contentHash);
      }
      return;
    }

    if (message.type === 'presence') {
      const others = message.clients.filter((client) => client.clientId !== this.clientId);
      this.presence.text = others.length === 0
        ? `Underroot: ${this.projectId}`
        : `Underroot: ${others.map((client) => client.name).join(', ')}`;
      return;
    }

    if (message.type === 'asset-manifest') {
      this.binaryManifest = message.manifest;
      await this.syncBinaryAssets();
      return;
    }

    if (message.type === 'doc-list') {
      this.projectUid = message.projectUid;
      this.docDescriptors.clear();
      for (const descriptor of message.files) {
        this.docDescriptors.set(descriptor.filePath, descriptor);
      }
      await this.materializeRemoteTextFiles();
      return;
    }

    if (message.type === 'error') {
      this.log(`server error: ${message.message}`);
      if (isAuthErrorMessage(message.message)) {
        this.hasShownAuthFailure = true;
        this.presence.text = 'Underroot: auth failed';
        void vscode.window.showErrorMessage(`Underroot authentication failed: ${message.message}`);
        return;
      }
      void vscode.window.showErrorMessage(`Underroot server error: ${message.message}`);
    }
  }

  private onDidChangeTextDocument(event: vscode.TextDocumentChangeEvent): void {
    const shared = this.docs.get(event.document.uri.toString());
    if (!shared) {
      return;
    }
    shared.applyLocalChange(event);
  }

  private updatePresence(document: vscode.TextDocument | undefined): void {
    const filePath = document && this.shouldSyncTextDocument(document) ? this.relativePathForUri(document.uri) : undefined;
    this.send({
      type: 'presence',
      projectId: this.projectId,
      clientId: this.clientId,
      name: this.clientName,
      filePath,
    });
  }

  private async setupTextWatchers(): Promise<void> {
    for (const watcher of this.textWatchers) {
      watcher.dispose();
    }
    this.textWatchers.length = 0;

    for (const pattern of this.textGlobs) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.workspaceFolder, pattern));
      const handle = async (uri: vscode.Uri) => {
        if (!matchesProjectScopes(this.relativePathForUri(uri), this.textGlobs, this.excludeGlobs)) {
          return;
        }
        await this.handleFilesystemTextChange(uri);
      };
      watcher.onDidCreate(handle, this, this.disposables);
      watcher.onDidChange(handle, this, this.disposables);
      this.textWatchers.push(watcher);
    }
  }

  private async setupBinaryWatchers(): Promise<void> {
    for (const watcher of this.binaryWatchers) {
      watcher.dispose();
    }
    this.binaryWatchers.length = 0;

    for (const pattern of this.binaryGlobs) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.workspaceFolder, pattern));
      const upload = async (uri: vscode.Uri) => {
        if (!matchesProjectScopes(this.relativePathForUri(uri), this.binaryGlobs, this.excludeGlobs)) {
          return;
        }
        await this.uploadBinary(uri);
      };
      watcher.onDidCreate(upload, this, this.disposables);
      watcher.onDidChange(upload, this, this.disposables);
      this.binaryWatchers.push(watcher);
    }
  }

  private async handleFilesystemTextChange(uri: vscode.Uri): Promise<void> {
    const lockKey = uri.toString();
    if (this.externalMergeLocks.has(lockKey)) {
      return;
    }
    this.externalMergeLocks.add(lockKey);

    try {
      const document = await vscode.workspace.openTextDocument(uri);
      await this.registerDocument(document, true);
      const shared = this.docs.get(lockKey);
      if (!shared) {
        return;
      }
      if (!shared.currentProjectUid && !this.docDescriptors.has(shared.relativePath)) {
        return;
      }
      if (shared.isApplyingManagedDocumentText()) {
        return;
      }

      const diskText = await fs.readFile(uri.fsPath, 'utf8');
      const currentText = shared.currentText;
      const descriptor = this.docDescriptors.get(shared.relativePath);
      if (descriptor && currentText.length === 0 && hashText(diskText) === descriptor.contentHash) {
        return;
      }
      if (diskText === currentText) {
        return;
      }

      if (document.isDirty) {
        await this.resolveExternalConflict(shared, diskText, 'The file has unsaved VSCode changes and external disk changes.');
        return;
      }

      const shadow = await this.readShadowRecord(shared.absolutePath);
      if (!shadow || !this.canAutoMerge(shared, shadow)) {
        await this.resolveExternalConflict(shared, diskText, 'Underroot could not prove the local shadow copy is a valid ancestor.');
        return;
      }

      const merged = mergeTexts(shadow.text, currentText, diskText);
      if (!merged.ok) {
        await this.resolveExternalConflict(shared, diskText, 'Underroot could not merge external disk changes with concurrent collaborative edits.');
        return;
      }

      if (merged.text === currentText) {
        await shared.materializeCurrentText();
        return;
      }

      await shared.overwriteWithText(merged.text, EXTERNAL_MERGE_ORIGIN);
      this.log(`merged external changes into ${shared.relativePath}`);
    } catch (error) {
      this.log(`failed to process external change for ${uri.fsPath}: ${String(error)}`);
    } finally {
      this.externalMergeLocks.delete(lockKey);
    }
  }

  private canAutoMerge(shared: SharedTextDocument, shadow: ShadowRecord): boolean {
    if (!shared.currentProjectUid || !this.projectUid) {
      return false;
    }
    if (shadow.metadata.serverOrigin !== this.binarySyncUrl) {
      return false;
    }
    if (shadow.metadata.projectUid !== shared.currentProjectUid) {
      return false;
    }
    if (shadow.metadata.relativePath !== shared.relativePath) {
      return false;
    }
    if (path.resolve(shadow.metadata.absolutePath) !== path.resolve(shared.absolutePath)) {
      return false;
    }
    if (shadow.metadata.baseHash !== hashText(shadow.text)) {
      return false;
    }
    if (shadow.metadata.baseRevision > shared.currentRevision) {
      return false;
    }
    return true;
  }

  private async resolveExternalConflict(shared: SharedTextDocument, diskText: string, reason: string): Promise<void> {
    const backupPath = `${shared.absolutePath}.bak`;
    await fs.writeFile(backupPath, diskText, 'utf8');

    const remoteText = shared.currentText;
    const remoteUri = await this.writeConflictSnapshot(shared, remoteText);
    const backupUri = vscode.Uri.file(backupPath);
    this.log(`external merge conflict in ${shared.relativePath}; local backup written to ${backupPath}`);

    while (true) {
      const choice = await vscode.window.showWarningMessage(
        `${reason} Choose which version should become authoritative for ${shared.relativePath}. A local backup was written to ${path.basename(backupPath)}.`,
        { modal: true },
        'Accept Local',
        'Accept Remote',
        'Open Diff',
      );

      if (choice === 'Accept Local') {
        await shared.overwriteWithText(diskText, EXTERNAL_MERGE_ORIGIN);
        return;
      }

      if (choice === 'Accept Remote') {
        await shared.materializeCurrentText();
        return;
      }

      if (choice === 'Open Diff') {
        await vscode.commands.executeCommand(
          'vscode.diff',
          uriWithLabel(backupUri, 'Local (.bak)'),
          uriWithLabel(remoteUri, 'Remote'),
          `Underroot conflict: ${shared.relativePath}`,
        );
        continue;
      }

      return;
    }
  }

  private async writeConflictSnapshot(shared: SharedTextDocument, text: string): Promise<vscode.Uri> {
    const dir = vscode.Uri.joinPath(this.shadowRootUri, 'conflicts');
    await fs.mkdir(dir.fsPath, { recursive: true });
    const safePath = shared.relativePath.replace(/[\\/]/g, '__');
    const file = vscode.Uri.joinPath(dir, `${safePath}.remote`);
    await fs.writeFile(file.fsPath, text, 'utf8');
    return file;
  }

  private async shadowPathsForAbsolutePath(absolutePath: string): Promise<{ dir: string; metaPath: string; textPath: string }> {
    const key = hashText(`${this.binarySyncUrl}\n${this.projectId}\n${this.workspaceFolder.uri.fsPath}\n${absolutePath}`);
    const dir = path.join(this.shadowRootUri.fsPath, 'shadow', key);
    return {
      dir,
      metaPath: path.join(dir, 'meta.json'),
      textPath: path.join(dir, 'base.txt'),
    };
  }

  private async readShadowRecord(absolutePath: string): Promise<ShadowRecord | undefined> {
    const paths = await this.shadowPathsForAbsolutePath(absolutePath);
    try {
      const [metadataRaw, text] = await Promise.all([
        fs.readFile(paths.metaPath, 'utf8'),
        fs.readFile(paths.textPath, 'utf8'),
      ]);
      return {
        metadata: JSON.parse(metadataRaw) as ShadowMetadata,
        text,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  private async writeShadowRecord(absolutePath: string, record: ShadowRecord): Promise<void> {
    const paths = await this.shadowPathsForAbsolutePath(absolutePath);
    await fs.mkdir(paths.dir, { recursive: true });
    await Promise.all([
      fs.writeFile(paths.metaPath, `${JSON.stringify(record.metadata, null, 2)}\n`, 'utf8'),
      fs.writeFile(paths.textPath, record.text, 'utf8'),
    ]);
  }

  private async syncBinaryAssets(): Promise<void> {
    for (const pattern of this.binaryGlobs) {
      const files = await vscode.workspace.findFiles(
        new vscode.RelativePattern(this.workspaceFolder, pattern),
        buildExcludeGlob(this.excludeGlobs),
      );
      for (const file of files) {
        await this.uploadBinary(file);
      }
    }

    for (const [assetPath, version] of Object.entries(this.binaryManifest)) {
      if (!matchesProjectScopes(assetPath, this.binaryGlobs, this.excludeGlobs)) {
        continue;
      }
      const uri = vscode.Uri.joinPath(this.workspaceFolder.uri, assetPath);
      let localHash = '';
      try {
        localHash = await sha256(await fs.readFile(uri.fsPath));
      } catch {
        localHash = '';
      }
      if (localHash === version.sha256) {
        continue;
      }
      const response = await this.authorizedFetch(`${this.binarySyncUrl}/api/projects/${encodeURIComponent(this.projectId)}/assets/content?path=${encodeURIComponent(assetPath)}`);
      if (!response.ok) {
        this.log(`failed to download asset ${assetPath}: ${response.status}`);
        continue;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      await fs.mkdir(path.dirname(uri.fsPath), { recursive: true });
      await fs.writeFile(uri.fsPath, bytes);
      this.log(`downloaded asset ${assetPath} v${version.version}`);
    }
  }

  private async uploadBinary(uri: vscode.Uri): Promise<void> {
    const bytes = await fs.readFile(uri.fsPath);
    const hash = await sha256(bytes);
    const assetPath = this.relativePathForUri(uri);
    if (this.binaryManifest[assetPath]?.sha256 === hash) {
      return;
    }
    const response = await this.authorizedFetch(`${this.binarySyncUrl}/api/projects/${encodeURIComponent(this.projectId)}/assets?path=${encodeURIComponent(assetPath)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    });
    if (!response.ok) {
      this.log(`failed to upload asset ${assetPath}: ${response.status}`);
      return;
    }
    this.log(`uploaded asset ${assetPath}`);
  }

  private findSharedDocumentByRelativePath(filePath: string): SharedTextDocument | undefined {
    return this.docsByRelativePath.get(filePath);
  }

  private get textGlobs(): string[] {
    return this.config.textGlobs ?? DEFAULT_TEXT_GLOBS;
  }

  private get binaryGlobs(): string[] {
    return this.config.binaryGlobs ?? DEFAULT_BINARY_GLOBS;
  }

  private get excludeGlobs(): string[] {
    return [UNDERROOT_CONFIG, ...(this.config.excludeGlobs ?? DEFAULT_EXCLUDE_GLOBS)];
  }

  private log(message: string): void {
    this.output.appendLine(message);
  }

  private async authorizedFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers ?? {});
    const authHeaders = await this.authHeaders();
    for (const [key, value] of Object.entries(authHeaders)) {
      headers.set(key, value);
    }
    return fetch(url, {
      ...init,
      headers,
    });
  }

  private async authHeaders(): Promise<Record<string, string>> {
    if (this.authMode === 'none') {
      return {};
    }

    if (this.authMode === 'basic') {
      const username = this.config.authUsername ?? '';
      const password = await this.context.secrets.get(basicPasswordSecretKey(this.projectId));
      if (!username || !password) {
        throw new Error('basic auth is configured but credentials are missing');
      }
      return {
        authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
      };
    }

    const token = await this.context.secrets.get(accessTokenSecretKey(this.projectId));
    if (!token) {
      throw new Error('bearer auth is configured but no access token is stored');
    }
    return {
      authorization: `Bearer ${token}`,
    };
  }
}

let connection: UnderrootConnection | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  context.subscriptions.push(vscode.commands.registerCommand('underroot.initializeProject', async () => {
    await initializeProject();
  }));
  context.subscriptions.push(vscode.commands.registerCommand('underroot.setBasicCredentials', async () => {
    await setBasicCredentials(context);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('underroot.setAccessToken', async () => {
    await setAccessToken(context);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('underroot.clearStoredAuth', async () => {
    await clearStoredAuth(context);
  }));

  const configWatcher = vscode.workspace.createFileSystemWatcher(`**/${UNDERROOT_CONFIG}`);
  const refreshConnection = async () => {
    const refreshedProject = await loadProjectContext();
    if (!refreshedProject) {
      return;
    }
    if (connection && connection.workspaceFolder.uri.toString() === refreshedProject.workspaceFolder.uri.toString() && connection.projectId === refreshedProject.config.projectId) {
      return;
    }
    connection?.dispose();
    connection = new UnderrootConnection(context, refreshedProject.workspaceFolder, refreshedProject.config);
    context.subscriptions.push(connection);
    await connection.connect();
  };
  configWatcher.onDidCreate(() => {
    void refreshConnection();
  });
  configWatcher.onDidChange(() => {
    void refreshConnection();
  });
  context.subscriptions.push(configWatcher);

  context.subscriptions.push(vscode.commands.registerCommand('underroot.connect', async () => {
    if (!connection) {
      await refreshConnection();
    }
    if (!connection) {
      return;
    }
    await connection.connect();
    await vscode.window.showInformationMessage(`Underroot connected to ${connection.projectId}`);
  }));

  context.subscriptions.push(vscode.commands.registerCommand('underroot.disconnect', async () => {
    connection?.disconnect();
    await vscode.window.showInformationMessage('Underroot disconnected');
  }));

  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(async (document) => {
    await connection?.registerDocument(document, true);
  }));

  const project = await loadProjectContext();
  if (!project) {
    return;
  }

  connection = new UnderrootConnection(context, project.workspaceFolder, project.config);
  context.subscriptions.push(connection);
  await connection.connect();
}

export function deactivate(): void {
  connection?.dispose();
}

async function loadProjectContext(): Promise<LoadedProject | undefined> {
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const configUri = vscode.Uri.joinPath(folder.uri, UNDERROOT_CONFIG);
    try {
      const raw = await fs.readFile(configUri.fsPath, 'utf8');
      const config = JSON.parse(raw) as UnderrootConfig;
      if (!isValidConfig(config)) {
        void vscode.window.showErrorMessage(`${UNDERROOT_CONFIG} in ${folder.name} is missing required fields`);
        return undefined;
      }
      return { workspaceFolder: folder, config };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        void vscode.window.showErrorMessage(`Failed to read ${UNDERROOT_CONFIG}: ${String(error)}`);
      }
    }
  }

  void vscode.window.showWarningMessage(`Underroot is idle. Create ${UNDERROOT_CONFIG} in your project root to enable sync.`);
  return undefined;
}

async function initializeProject(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    void vscode.window.showErrorMessage('Open a workspace folder before initializing underroot.');
    return;
  }

  const folder = folders.length === 1
    ? folders[0]
    : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Select the project root for underroot.json' });
  if (!folder) {
    return;
  }

  const defaultProjectId = folder.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  const projectId = await vscode.window.showInputBox({
    prompt: 'Underroot project ID',
    value: defaultProjectId || 'paper',
    validateInput: (value) => value.trim() ? undefined : 'projectId is required',
  });
  if (!projectId) {
    return;
  }

  const configUri = vscode.Uri.joinPath(folder.uri, UNDERROOT_CONFIG);
  try {
    await fs.access(configUri.fsPath);
    const overwrite = await vscode.window.showWarningMessage(
      `${UNDERROOT_CONFIG} already exists in ${folder.name}. Overwrite it?`,
      { modal: true },
      'Overwrite',
    );
    if (overwrite !== 'Overwrite') {
      return;
    }
  } catch {
    // File does not exist yet.
  }

  const config: UnderrootConfig = {
    projectId,
    serverUrl: 'ws://localhost:3000/collab',
    binarySyncUrl: 'http://localhost:3000',
    authMode: 'none',
    textGlobs: DEFAULT_TEXT_GLOBS,
    binaryGlobs: DEFAULT_BINARY_GLOBS,
    excludeGlobs: DEFAULT_EXCLUDE_GLOBS,
  };
  await fs.writeFile(configUri.fsPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  const document = await vscode.workspace.openTextDocument(configUri);
  await vscode.window.showTextDocument(document);
  void vscode.window.showInformationMessage(`Created ${UNDERROOT_CONFIG} for project ${projectId}.`);
}

function buildExcludeGlob(patterns: string[]): string | undefined {
  if (patterns.length === 0) {
    return undefined;
  }
  return `{${patterns.join(',')}}`;
}

function matchesProjectScopes(relativePath: string, includeGlobs: string[], excludeGlobs: string[]): boolean {
  const included = includeGlobs.some((pattern) => minimatch(relativePath, pattern));
  if (!included) {
    return false;
  }
  return !excludeGlobs.some((pattern) => minimatch(relativePath, pattern));
}

function minimatch(filePath: string, pattern: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/');
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/?/g, '::DOUBLE_STAR_DIR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR_DIR::/g, '(?:.*/)?');
  return new RegExp(`^${escaped}$`).test(normalizedPath);
}

function hashText(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function sha256(bytes: Buffer): Promise<string> {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function setBasicCredentials(context: vscode.ExtensionContext): Promise<void> {
  const project = await loadProjectContext();
  if (!project) {
    return;
  }
  const username = await vscode.window.showInputBox({
    prompt: 'Basic auth username',
    value: project.config.authUsername ?? '',
    validateInput: (value) => value.trim() ? undefined : 'username is required',
  });
  if (!username) {
    return;
  }
  const password = await vscode.window.showInputBox({
    prompt: 'Basic auth password',
    password: true,
    validateInput: (value) => value ? undefined : 'password is required',
  });
  if (!password) {
    return;
  }
  await writeProjectConfig(project.workspaceFolder, {
    ...project.config,
    authMode: 'basic',
    authUsername: username,
  });
  await context.secrets.store(basicPasswordSecretKey(project.config.projectId), password);
  await reconnectWithProjectConfig(context);
  void vscode.window.showInformationMessage('Underroot basic auth credentials stored and connection verified.');
}

async function setAccessToken(context: vscode.ExtensionContext): Promise<void> {
  const project = await loadProjectContext();
  if (!project) {
    return;
  }
  const token = await vscode.window.showInputBox({
    prompt: 'Underroot bearer token',
    password: true,
    validateInput: (value) => value.trim() ? undefined : 'token is required',
  });
  if (!token) {
    return;
  }
  await writeProjectConfig(project.workspaceFolder, {
    ...project.config,
    authMode: 'bearer',
    authUsername: undefined,
  });
  await context.secrets.store(accessTokenSecretKey(project.config.projectId), token.trim());
  await reconnectWithProjectConfig(context);
  void vscode.window.showInformationMessage('Underroot bearer token stored and connection verified.');
}

async function clearStoredAuth(context: vscode.ExtensionContext): Promise<void> {
  const project = await loadProjectContext();
  if (project) {
    await context.secrets.delete(basicPasswordSecretKey(project.config.projectId));
    await context.secrets.delete(accessTokenSecretKey(project.config.projectId));
  }
  if (project) {
    await writeProjectConfig(project.workspaceFolder, {
      ...project.config,
      authMode: 'none',
      authUsername: undefined,
    });
  }
  void vscode.window.showInformationMessage('Underroot stored auth cleared.');
}

async function reconnectWithProjectConfig(context: vscode.ExtensionContext): Promise<void> {
  const project = await loadProjectContext();
  if (!project) {
    return;
  }

  connection?.dispose();
  connection = new UnderrootConnection(context, project.workspaceFolder, project.config);
  context.subscriptions.push(connection);
  await connection.connect();
}

function isValidConfig(config: Partial<UnderrootConfig>): config is UnderrootConfig {
  return typeof config.projectId === 'string'
    && typeof config.serverUrl === 'string'
    && typeof config.binarySyncUrl === 'string'
    && (config.authMode === 'none' || config.authMode === 'basic' || config.authMode === 'bearer');
}

async function writeProjectConfig(workspaceFolder: vscode.WorkspaceFolder, config: UnderrootConfig): Promise<void> {
  const configUri = vscode.Uri.joinPath(workspaceFolder.uri, UNDERROOT_CONFIG);
  await fs.writeFile(configUri.fsPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function basicPasswordSecretKey(projectId: string): string {
  return `underroot.basicPassword:${projectId}`;
}

function accessTokenSecretKey(projectId: string): string {
  return `underroot.accessToken:${projectId}`;
}

function isAuthErrorMessage(message: string): boolean {
  return /unauthorized|invalid bearer token|missing trusted identity header|forbidden/i.test(message);
}

function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const matches = text.match(/.*?(?:\n|$)/g) ?? [];
  return matches.filter((line) => line.length > 0);
}

function mergeTexts(base: string, remote: string, local: string): { ok: true; text: string } | { ok: false } {
  const result = diff3Merge(splitLines(remote), splitLines(base), splitLines(local));
  const merged: string[] = [];
  for (const chunk of result) {
    if ('ok' in chunk) {
      merged.push(...chunk.ok);
      continue;
    }
    return { ok: false };
  }
  return { ok: true, text: merged.join('') };
}

function uriWithLabel(uri: vscode.Uri, label: string): vscode.Uri {
  return uri.with({ fragment: label });
}
