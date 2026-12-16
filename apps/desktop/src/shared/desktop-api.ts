export type BrowserSignalEvent =
  | { type: 'rtc-join'; sessionId: string; clientId: string }
  | { type: 'rtc-leave'; sessionId: string; clientId: string }
  | {
      type: 'rtc-signal';
      sessionId: string;
      clientId: string;
      payload: { type: 'answer' | 'ice'; sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit };
    };

export type BrowserSession = {
  id: string;
  kind: 'file' | 'screen' | 'service';
  name: string;
  expiresAt: number;
  url: string;
  completed: number;
  needsWebRtc?: boolean;
  needsH264?: boolean;
  needsJpeg?: boolean;
  viewers: { id: number; name: string; state: 'pending' | 'approved' | 'denied' }[];
};

export type ScreenSource = {
  id: string;
  name: string;
  kind: 'display' | 'window';
  thumbnail?: Uint8Array;
};

export type LoginItemState = 'enabled' | 'disabled' | 'requires-approval' | 'not-found';

export interface DesktopApi {
  copyFingerprint(expected: string): Promise<boolean>;
  copyPairingDetails(expected: string): Promise<boolean>;
  identity(retry?: boolean): Promise<unknown>;
  loginItem(): Promise<LoginItemState | null>;
  setLoginItem(enabled: boolean): Promise<LoginItemState | null>;
  pairingAlerts(): Promise<boolean | null>;
  setPairingAlerts(enabled: boolean): Promise<boolean>;
  startMinimized(): Promise<boolean | null>;
  setStartMinimized(enabled: boolean): Promise<boolean>;
  keepRunning(): Promise<boolean | null>;
  setKeepRunning(enabled: boolean): Promise<boolean>;
  showMenuBar(): Promise<boolean | null>;
  setShowMenuBar(enabled: boolean): Promise<boolean>;
  renameDevice(name: string): Promise<unknown>;
  setInterfaceApproval(adapter: string, approved: boolean): Promise<boolean>;
  setListener(action: 'start' | 'stop', adapter?: string, bind?: string, pairing?: boolean): Promise<unknown>;
  listenerStatus(): Promise<unknown>;
  copyLanAddress(expected: string): Promise<boolean>;
  copyNetworkReport(): Promise<boolean>;
  checkScope(adapter: string, address: string): Promise<unknown>;
  interfaces(): Promise<unknown>;
  discover(): Promise<unknown>;
  resolveDiscovery(adapter: string, name: string): Promise<unknown>;
  pairingRequests(): Promise<unknown>;
  startPairing(adapter: string, endpoint: string, pin: string): Promise<'paired' | 'cancelled' | 'failed'>;
  cancelPairing(): Promise<void>;
  decidePairing(id: string, approve: boolean, code?: string): Promise<boolean>;
  probePeerIdentity(adapter: string, endpoint: string): Promise<string | null>;
  matchTrustedPeer(adapter: string, endpoint: string): Promise<string | null>;
  trustedPeers(): Promise<unknown>;
  screenSignaling(
    action: "pending" | "send" | "decide" | "stop" | "view" | "native-start" | "native-stop" | "control-check" | "control-allow" | "input",
    command?: unknown,
  ): Promise<unknown>;
  releaseScreenPreview(): Promise<void>;
  onScreenWindowClosing(callback: () => void): () => void;
  setScreenSessionActive(active: boolean): Promise<void>;
  onStopScreenSharing(callback: () => void): () => void;
  openScreenViewer(
    sessionId: string,
    target?: { adapter: string; endpoint: string; fingerprint: string },
  ): Promise<boolean>;
  screenPreviewAvailable(): Promise<boolean>;
  openScreenRecordingSettings(): Promise<boolean>;
  screenPreviewSources(): Promise<
    | { status: "ready"; sources: ScreenSource[] }
    | { status: "denied" | "restricted" | "not-determined" | "unavailable" }
  >;
  selectScreenPreviewSource(id: string): Promise<boolean>;
  openInbox(): Promise<'opened' | 'missing' | 'failed'>;
  openNotices(): Promise<'opened' | 'unavailable' | 'failed'>;
  openTunnelUrl(endpoint: string): Promise<boolean>;
  discoverServices(adapter: string, endpoint: string, fingerprint: string): Promise<unknown>;
  revealInboxFile(fileName: string): Promise<'opened' | 'missing' | 'failed'>;
  permissionActivity(): Promise<unknown>;
  clearPermissionActivity(): Promise<boolean>;
  inboxAccess(): Promise<unknown>;
  setInboxAccess(fingerprint: string, allowed: boolean, duration?: 'until-revoked' | 'hour' | 'day'): Promise<boolean>;
  activitySnapshot(): Promise<unknown>;
  activityLatency(adapter: string, endpoint: string, pin: string): Promise<{ verified: boolean; latencyMs?: number; handshake?: boolean; pairingRejected?: boolean; error?: string }>;
  fileSnapshot(): Promise<unknown>;
  deleteTransferHistory(id: string): Promise<boolean>;
  clearTransferHistory(): Promise<boolean>;
  serviceSnapshot(): Promise<unknown>;
  serviceAction(action: string, input: Record<string, string>): Promise<{ ok: boolean; error?: string }>;
  decideFile(id: string, allow: boolean): Promise<boolean>;
  browserStart(kind: BrowserSession['kind'], serviceId?: string, durationMinutes?: number): Promise<BrowserSession | { error: string } | null>;
  browserExtend(minutes?: number): Promise<BrowserSession | null>;
  browserStatus(): Promise<BrowserSession | null>;
  browserStop(): Promise<void>;
  browserViewer(sessionId: string, id: number, approve: boolean): Promise<BrowserSession | null>;
  browserFrame(id: string, bytes: Uint8Array): Promise<boolean>;
  browserSignal(sessionId: string, clientId: string, payload: unknown): Promise<boolean>;
  onBrowserSignal(callback: (message: BrowserSignalEvent) => void): () => void;
  browserCopy(): Promise<boolean>;
  selectFile(): Promise<string | string[] | null>;
  selectFolder(): Promise<string[] | null>;
  selectDroppedFile(file: File): Promise<string | null>;
  selectDroppedFiles(files: FileList | File[]): Promise<string[] | null>;
  clearSelectedFile(): Promise<boolean>;
  removeSelectedFile(index: number): Promise<string[] | null>;
  getSelectedFiles(): Promise<string[]>;
  sendFile(adapter: string, endpoint: string, pin: string): Promise<'completed' | 'cancelled' | 'failed' | `failed:${string}`>;
  cancelFileSend(): Promise<void>;
  pingPeer(adapter: string, endpoint: string, pin: string): Promise<{ verified: boolean; latencyMs?: number; error?: string }>;
  clipboardState(): Promise<unknown>;
  clipboardAccess(): Promise<string[] | null>;
  setClipboardPolicy(enabled: boolean): Promise<unknown>;
  setClipboardAccess(fingerprint: string, allowed: boolean, duration?: 'until-revoked' | 'hour' | 'day'): Promise<boolean>;
  clearClipboard(): Promise<boolean>;
  sendClipboard(adapter: string, endpoint: string, pin: string, text?: string): Promise<{ ok: boolean; error?: string }>;
  copyReceivedClipboard(text: string): Promise<boolean>;
  syncFolders(): Promise<unknown>;
  pickSyncDirectory(): Promise<string | null>;
  addSyncFolder(id: string, folderPath: string, mode: 'send-only' | 'receive-only' | 'bidirectional'): Promise<unknown>;
  removeSyncFolder(id: string): Promise<boolean>;
  scanSyncFolder(id: string): Promise<unknown>;
  setSyncFolderPaused(id: string, paused: boolean): Promise<unknown>;
  setSyncAccess(fingerprint: string, folderId: string, allowed: boolean): Promise<boolean>;
  syncWithPeer(id: string, adapter: string, endpoint: string, pin: string, peerLabel?: string): Promise<unknown>;
  discoverSyncFolders(adapter: string, endpoint: string, fingerprint: string): Promise<unknown>;
  mountExports(): Promise<unknown>;
  exportMountFolder(id: string, path: string, readOnly: boolean): Promise<unknown>;
  unexportMountFolder(id: string): Promise<boolean>;
  setMountAccess(fingerprint: string, mountId: string, allowed: boolean): Promise<boolean>;
  mounts(): Promise<unknown>;
  discoverResources(adapter: string, endpoint: string, fingerprint: string): Promise<unknown>;
  openMount(adapter: string, endpoint: string, fingerprint: string, remoteId: string, mountPoint?: string): Promise<unknown>;
  attachNativeMount(id: string, mountPoint?: string): Promise<unknown>;
  browseResource(id: string, subPath?: string): Promise<unknown>;
  streamResourceChunk(id: string, filePath: string, offset: number, length: number, etag?: string): Promise<unknown>;
  createResourceDir(id: string, dirPath: string): Promise<{ ok: boolean; error?: string }>;
  deleteResourceEntry(id: string, targetPath: string): Promise<{ ok: boolean; error?: string }>;
  renameResourceEntry(id: string, oldPath: string, newPath: string): Promise<{ ok: boolean; error?: string }>;
  writeResourceFile(id: string, filePath: string, content: string): Promise<{ ok: boolean; error?: string }>;
  pollResourceEvents(id: string, since: number): Promise<unknown>;
  closeMount(id: string): Promise<boolean>;
  openMountInFinder(target: string): Promise<boolean>;
  nearbyStatus(): Promise<unknown>;
  nearbyAdvertise(enabled: boolean): Promise<unknown>;
  nearbyScan(): Promise<unknown>;
  nearbyConnect(serviceName: string): Promise<unknown>;
  nearbyPair(endpoint: string, fingerprint: string): Promise<{ ok: boolean; error?: string }>;
  trustPeer(adapter: string, endpoint: string, fingerprint: string): Promise<boolean>;
  revokePeer(fingerprint: string): Promise<boolean>;
  onNavigate(callback: (page: 'Devices' | 'Sharing' | 'Sync' | 'Live Resources' | 'Services' | 'Network' | 'Settings') => void): () => void;
}
