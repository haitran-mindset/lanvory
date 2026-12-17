const { app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, Notification, nativeTheme, shell, systemPreferences } = require('electron');
const { createBrowserAccess } = require('./browser-access.cjs');
const { createScreenStream } = require('./screen-stream.cjs');
const { createScreenViewer } = require('./screen-viewer.cjs');
const { createScreenSourceFinder, installScreenPreview } = require('./screen-preview.cjs');
const { confirmScreenPreview } = require('./screen-preview-confirmation.cjs');
const { execFile, spawn } = require('node:child_process');
const http = require('node:http');
const { existsSync, lstatSync, readdirSync, writeFileSync, rmSync } = require('node:fs');
const { promisify } = require('node:util');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createMenuBar, createPairingAlerts, stopOwnedDaemon } = require('./native-lifecycle.cjs');
const { checkForDesktopUpdate } = require('./release-update.cjs');

const exec = promisify(execFile);
const bundle = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '../../../../bin');
const findScreenSources = createScreenSourceFinder({
  permission: () => systemPreferences.getMediaAccessStatus('screen'),
  requestPermission: () => require(path.join(bundle, 'screen-permission.node')).requestScreenAccess(),
});
const index = path.join(__dirname, '../../dist/index.html');
const screenSender = createScreenStream(path.join(bundle, 'lanvory'));
const daemonMediaAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
function daemonSocketPath() {
  const stateDir = process.env.LANVORY_STATE_DIR || path.join(app.getPath('home'), '.lanvory');
  return path.join(stateDir, 'daemon.sock');
}
function postDaemonJson(routePath, payload, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload ?? {});
    const req = http.request(
      {
        socketPath: daemonSocketPath(),
        agent: daemonMediaAgent,
        path: routePath,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode >= 400) return resolve(null);
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end(body);
  });
}
const inputQueue = [];
let pendingMovePayload = null;
let pendingScrollPayload = null;
let inputInFlight = false;
function drainInputQueue() {
  if (inputInFlight) return;
  let next = null;
  if (inputQueue.length > 0) {
    next = inputQueue.shift();
  } else if (pendingScrollPayload) {
    next = pendingScrollPayload;
    pendingScrollPayload = null;
  } else if (pendingMovePayload) {
    next = pendingMovePayload;
    pendingMovePayload = null;
  }
  if (!next) return;
  inputInFlight = true;
  void postDaemonJson('/v1/screen-signaling/input', next.payload, 2500)
    .then(
      (res) => next.resolve(res),
      () => next.resolve(null),
    )
    .finally(() => {
      inputInFlight = false;
      drainInputQueue();
    });
}
function queueScreenInput(payload) {
  const type = payload?.input?.type;
  return new Promise((resolve) => {
    if (type === 'move') {
      if (pendingMovePayload) pendingMovePayload.resolve({ ok: true });
      pendingMovePayload = { payload, resolve };
    } else if (type === 'scroll') {
      if (pendingScrollPayload) {
        const prev = pendingScrollPayload.payload.input;
        const nextDx = Math.max(-240, Math.min(240, (prev.dx || 0) + (payload.input.dx || 0)));
        const nextDy = Math.max(-240, Math.min(240, (prev.dy || 0) + (payload.input.dy || 0)));
        pendingScrollPayload.resolve({ ok: true });
        pendingScrollPayload = {
          payload: { ...payload, input: { ...payload.input, dx: nextDx, dy: nextDy } },
          resolve,
        };
      } else {
        pendingScrollPayload = { payload, resolve };
      }
    } else {
      if (inputQueue.length >= 64) inputQueue.shift()?.resolve(null);
      inputQueue.push({ payload, resolve });
    }
    drainInputQueue();
  });
}
const browserAccess = createBrowserAccess({
  readListener,
  readService: async (id) => {
    const { stdout } = await exec(path.join(bundle, 'lanvory'), ['services', 'list'], { timeout: 4000, maxBuffer: 131072 });
    return JSON.parse(stdout).find((service) => service.id === id)?.target;
  },
  onSignal: (message) => {
    if (window && !window.isDestroyed()) {
      window.webContents.send('lanvory:browser-signal', message);
    }
  },
});
let window;
let daemon;
let stopping = false;
let quitWait;
let menuBar;
let backgroundCheck;
let ready = false;
let identityRequest;
let interfacesRequest;
let discoveryRequest;
let trustRequest;
let activePair;
let pairingSnapshot;
let selectedFiles = [];
let filePickerOpen = false;
let activeSend;
let fileSnapshot;
let serviceSnapshot;
let nextStart = 0;
let startupFailed = false;
let daemonStartedAt;
let recoveryTimer;
let updateCheck;
let updatePromptShown = false;
const updateCheckController = new AbortController();
const slowStartupMs = 8000;

function permissionArgs(action, fingerprint, capability, resource, duration = 'until-revoked') {
  if (!['until-revoked', 'hour', 'day'].includes(duration) || (action !== 'grant' && duration !== 'until-revoked')) {
    return null;
  }
  const args = ['permissions', action, fingerprint, capability, resource];
  if (duration !== 'until-revoked') {
    const hours = duration === 'hour' ? 1 : 24;
    args.push(new Date(Date.now() + hours * 3600000).toISOString());
  }
  return args;
}

function readIdentity() {
  identityRequest ??= exec(path.join(bundle, 'lanvory'), ['identity'], {
    timeout: 4000,
    maxBuffer: 4096,
  }).then(({ stdout }) => JSON.parse(stdout)).finally(() => {
    identityRequest = undefined;
  });
  return identityRequest;
}

async function daemonStatus(retry = false) {
  const observedDaemon = daemon;
  try {
    const device = await readIdentity();
    if (daemon === observedDaemon) daemonStartedAt = undefined;
    if (!stopping && menuBar) {
      menuBar.setStatus('online');
      if (!window?.isVisible()) void readListener().catch(() => {});
    }
    return { device };
  } catch {
    if (retry) startDaemon();
    const startupPending = daemonStartedAt !== undefined;
    const startupSlow = startupPending && performance.now() - daemonStartedAt >= slowStartupMs;
    if (!stopping) menuBar?.setStatus(daemon ? (startupSlow ? 'slow' : 'starting') : 'unavailable');
    return { device: null, startupFailed, startupPending, startupSlow };
  }
}

function readInterfaces() {
  interfacesRequest ??= exec(path.join(bundle, 'lanvory'), ['network'], {
    timeout: 4000,
    maxBuffer: 65536,
  }).then(({ stdout }) => JSON.parse(stdout)).finally(() => {
    interfacesRequest = undefined;
  });
  return interfacesRequest;
}

async function readListener() {
  try {
    const { stdout } = await exec(path.join(bundle, 'lanvory'), ['network', 'listener'], { timeout: 4000, maxBuffer: 4096 });
    const listener = JSON.parse(stdout);
    menuBar?.setLocalNetwork(listener?.state === 'listening');
    return listener;
  } catch (error) {
    menuBar?.setLocalNetwork(false);
    throw error;
  }
}

function assertTrustedFrame(event) {
  const contents = window?.webContents;
  if (!contents || event.sender !== contents || !event.senderFrame
      || event.senderFrame !== contents.mainFrame || event.senderFrame.url !== pathToFileURL(index).href) {
    throw new Error('Unauthorized desktop IPC caller');
  }
}

function startDaemon() {
  if (daemon || stopping || Date.now() < nextStart) return;
  nextStart = Date.now() + 5000;
  startupFailed = false;
  const child = spawn(path.join(bundle, 'lanvoryd'), [], { stdio: 'ignore' });
  daemon = child;
  daemonStartedAt = performance.now();
  function stopped() {
    if (daemon !== child) return;
    const wasReady = daemonStartedAt === undefined;
    daemon = undefined;
    daemonStartedAt = undefined;
    startupFailed = true;
    if (stopping) return;
    menuBar?.setStatus('unavailable');
    if (wasReady) {
      clearTimeout(recoveryTimer);
      recoveryTimer = setTimeout(() => {
        void daemonStatus(true);
      }, Math.max(0, nextStart - Date.now()));
    }
  }
  child.once('error', stopped);
  child.once('exit', stopped);
}

function readPairingRequests() {
  pairingSnapshot ??= exec(path.join(bundle, 'lanvory'), ['pairing', 'list'], { timeout: 4000, maxBuffer: 16384 })
    .then(({ stdout }) => JSON.parse(stdout)).catch(() => null).finally(() => { pairingSnapshot = undefined; });
  return pairingSnapshot;
}

let pairingNotification;
let notifiedOffers = new Set();
let notifiedScreenInvite;
const alertPairing = createPairingAlerts(() => {
  pairingNotification?.close();
  const notice = new Notification({
    title: 'Lanvory pairing request',
    body: 'Open Lanvory to review the request.',
  });
  pairingNotification = notice;
  const release = () => {
    if (pairingNotification === notice) pairingNotification = undefined;
  };
  notice.once('click', () => { release(); openWindow(); });
  notice.once('close', release);
  notice.once('failed', release);
  notice.show();
});

function loginItemState() {
  const { status, openAtLogin } = app.getLoginItemSettings();
  if (status === 'requires-approval') return 'requires-approval';
  if (status === 'not-found') return 'not-found';
  return openAtLogin || status === 'enabled' ? 'enabled' : 'disabled';
}

function profileFlag(name) {
  return path.join(app.getPath('userData'), name);
}

function keepRunningEnabled() {
  return !existsSync(profileFlag('disable-background'));
}

function menuBarIconEnabled() {
  return !existsSync(profileFlag('hide-menu-bar'));
}

function initMenuBar() {
  if (process.platform !== 'darwin' || menuBar) return;
  menuBar = createMenuBar({
    open: openWindow,
    navigate: (targetPage) => {
      openWindow();
      if (['Devices', 'Sharing', 'Services', 'Network', 'Settings'].includes(targetPage)) {
        window?.webContents.send('lanvory:navigate', targetPage);
      }
    },
    stopScreenSharing: () => window?.webContents.send('lanvory:stop-screen-sharing'),
    retry: () => { void daemonStatus(true); },
    quit: () => app.quit(),
  });
}

function setProfileFlag(name, enabled) {
  const filename = profileFlag(name);
  try {
    if (enabled) {
      writeFileSync(filename, '', { flag: 'wx', mode: 0o600 });
    } else {
      rmSync(filename, { force: true });
    }
    return true;
  } catch (error) {
    return enabled && error.code === 'EEXIST';
  }
}

function pairingAlertsEnabled() {
  return Notification.isSupported() && !existsSync(profileFlag('mute-pairing-notifications'));
}

let screenPreview;
let screenViewerWindow;
let browserThrottleRestore;

function updateBrowserThrottling(active) {
  const contents = window && !window.isDestroyed() ? window.webContents : undefined;
  if (active) {
    if (contents && browserThrottleRestore === undefined) {
      browserThrottleRestore = contents.getBackgroundThrottling();
      contents.setBackgroundThrottling(false);
    }
    return;
  }
  if (browserThrottleRestore !== undefined) {
    if (contents) contents.setBackgroundThrottling(browserThrottleRestore);
    browserThrottleRestore = undefined;
  }
}

function createWindow(show = true) {
  const devIcon = path.join(__dirname, '../../assets/icon.png');
  const hasDevIcon = !app.isPackaged && existsSync(devIcon);
  if (process.platform === 'darwin' && hasDevIcon) {
    app.dock?.setIcon(devIcon);
  }
  window = new BrowserWindow({
    show,
    width: 1400,
    height: 840,
    minWidth: 610,
    minHeight: 540,
    ...(hasDevIcon ? { icon: devIcon } : {}),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: '#101314',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  screenPreview = process.platform === 'darwin'
    ? installScreenPreview({
        window, indexUrl: pathToFileURL(index).href, desktopCapturer,
        confirmPreview: (name) => confirmScreenPreview(BrowserWindow, window, name, nativeTheme.shouldUseDarkColors),
      })
    : undefined;
  window.on('close', (event) => {
    if (process.platform === 'darwin' && keepRunningEnabled() && !stopping) {
      event.preventDefault();
      window.hide();
    }
  });
  window.webContents.on('render-process-gone', () => { browserAccess.stop(); menuBar?.setScreenSharing(false); screenViewerWindow?.reset(); });
  window.on('closed', () => { browserAccess.stop(); screenViewerWindow?.reset(); menuBar?.setScreenSharing(false); screenPreview = undefined; window = undefined; selectedFiles = []; activeSend?.abort(); });
  return window.loadFile(index);
}

function failStartup() {
  process.exitCode = 1;
  app.quit();
}

async function offerDesktopUpdate() {
  if (!app.isPackaged || process.platform !== 'darwin' || stopping || updatePromptShown || !window?.isVisible()) return;

  updateCheck ??= checkForDesktopUpdate({
    currentVersion: app.getVersion(),
    architecture: process.arch,
    signal: updateCheckController.signal,
  });

  const update = await updateCheck;
  const parent = window;
  if (!update || stopping || updatePromptShown || !parent?.isVisible() || parent.isMinimized()) return;
  updatePromptShown = true;

  try {
    const { response } = await dialog.showMessageBox(parent, {
      type: 'info',
      title: 'Lanvory update',
      message: `Lanvory ${update.version} is available`,
      detail: 'Download the disk image, then quit Lanvory and replace it in Applications. Open Lanvory again after installing.',
      buttons: ['Download update', 'Later'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      signal: updateCheckController.signal,
    });
    if (response === 0 && !stopping) await shell.openExternal(update.url);
  } catch {
    if (!stopping && !parent.isDestroyed()) {
      dialog.showErrorBox('Lanvory update', 'The update could not be opened. You can download it from Lanvory’s GitHub Releases page.');
    }
  }
}

function openWindow() {
  if (!ready || stopping) return;
  if (!window) {
    createWindow().then(offerDesktopUpdate).catch(failStartup);
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  void offerDesktopUpdate();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', openWindow);
  app.on('activate', openWindow);
  app.whenReady().then(async () => {
    screenViewerWindow = createScreenViewer({
      pullFrame: (id, after) =>
        postDaemonJson('/v1/screen-signaling/view', { id, after, wait: true }, 3500),
      sendInput: (target, id, input) =>
        queueScreenInput({ id, ...target, input }),
    });
    let screenCommands = 0;
    let inputControlModule;
    let inputControlLoaded = false;
    function getInputControl() {
      if (process.platform !== 'darwin') return null;
      if (!inputControlLoaded) {
        inputControlLoaded = true;
        try {
          inputControlModule = require(path.join(bundle, 'input-control.node'));
        } catch {
          inputControlModule = null;
        }
      }
      return inputControlModule;
    }
    let inputStreamReq = null;
    let controlDesired = false;
    let inputStreamRetry = null;
    function stopInputStream() {
      controlDesired = false;
      if (inputStreamRetry) {
        clearTimeout(inputStreamRetry);
        inputStreamRetry = null;
      }
      if (inputStreamReq) {
        try { inputStreamReq.destroy(); } catch {}
        inputStreamReq = null;
      }
      try { getInputControl()?.dispatchInput('', 'release_all'); } catch {}
    }
    function scheduleInputStreamRetry() {
      if (!controlDesired || inputStreamRetry || inputStreamReq) return;
      inputStreamRetry = setTimeout(() => {
        inputStreamRetry = null;
        if (controlDesired) startInputStream();
      }, 500);
    }
    function startInputStream() {
      controlDesired = true;
      if (process.platform !== 'darwin' || inputStreamReq) return;
      const addon = getInputControl();
      if (!addon) return;
      const req = http.get(
        {
          socketPath: daemonSocketPath(),
          path: '/v1/screen-signaling/input-stream',
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            if (inputStreamReq === req) {
              inputStreamReq = null;
              scheduleInputStreamRetry();
            }
            return;
          }
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            buf += chunk;
            let idx = buf.indexOf('\n');
            while (idx !== -1) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (line) {
                try {
                  const msg = JSON.parse(line);
                  const ev = msg?.event;
                  if (ev?.type) {
                    addon.dispatchInput(
                      msg.sourceId || '',
                      ev.type,
                      ev.x ?? 0.5,
                      ev.y ?? 0.5,
                      ev.dx ?? 0,
                      ev.dy ?? 0,
                      ev.button || '',
                      ev.code || '',
                      Boolean(ev.shift),
                      Boolean(ev.ctrl),
                      Boolean(ev.alt),
                      Boolean(ev.meta),
                    );
                  }
                } catch {}
              }
              idx = buf.indexOf('\n');
            }
          });
          res.on('end', () => {
            if (inputStreamReq === req) {
              inputStreamReq = null;
              try { addon.dispatchInput('', 'release_all'); } catch {}
              scheduleInputStreamRetry();
            }
          });
        },
      );
      inputStreamReq = req;
      req.on('error', () => {
        if (inputStreamReq === req) {
          inputStreamReq = null;
          try { addon.dispatchInput('', 'release_all'); } catch {}
          scheduleInputStreamRetry();
        }
      });
    }
    ipcMain.handle('lanvory:screen-signaling', async (event, action, command) => {
      assertTrustedFrame(event);
      if (!screenPreview || !['pending', 'send', 'decide', 'stop', 'view', 'native-start', 'native-stop', 'control-check', 'control-allow', 'input'].includes(action)) return null;
      if (action === 'send' && command?.signal?.action === 'frame') return screenSender.request(action, command);
      if (action === 'input') return queueScreenInput(command);
      if (action === 'control-check' && process.platform === 'darwin') {
        const trusted = systemPreferences.isTrustedAccessibilityClient(Boolean(command?.prompt));
        if (command?.openSettings) {
          await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility').catch(() => {});
        }
        return { accessibility: trusted };
      }
      if (action === 'view') {
        if (screenViewerWindow.isOpen(command?.id)) {
          return {
            state: 'accepted',
            sequence: screenViewerWindow.sequence(command?.id),
            still: true,
            wait: false,
          };
        }
        return postDaemonJson('/v1/screen-signaling/view', command, 3500).then((reply) => {
          screenViewerWindow.update(command?.id, reply);
          return reply;
        });
      }
      const input = JSON.stringify(command ?? {});
      if (Buffer.byteLength(input) > 62 * 1024 || screenCommands >= 4) return null;
      screenCommands++;
      return new Promise((resolve) => {
        const p2pOffer = action === 'send' && command?.adapter === 'p2p' && command?.signal?.action === 'offer';
        const child = execFile(path.join(bundle, 'lanvory'), ['screen-signaling', action],
          { timeout: p2pOffer ? 8500 : 3500, maxBuffer: 64 * 1024 }, (error, stdout) => {
            screenCommands--;
            if (error) return resolve(null);
            let parsed = null;
            try { parsed = JSON.parse(stdout); } catch { parsed = null; }
            if (action === 'control-allow') {
              if (parsed?.allowed) startInputStream();
              else stopInputStream();
            }
            resolve(parsed);
          });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
      });
    });
    ipcMain.handle('lanvory:screen-preview-available', (event) => {
      assertTrustedFrame(event);
      return Boolean(screenPreview);
    });
    ipcMain.handle('lanvory:screen-preview-sources', async (event) => {
      assertTrustedFrame(event);
      if (!screenPreview) return { status: 'unavailable' };
      if (!window?.isVisible() || window.isMinimized()) return { status: 'unavailable' };
      return findScreenSources(screenPreview.list);
    });
    ipcMain.handle('lanvory:screen-preview-settings', async (event) => {
      assertTrustedFrame(event);
      if (!screenPreview) return false;
      return shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
        .then(() => true, () => false);
    });
    ipcMain.handle('lanvory:screen-session-active', (event, active) => {
      assertTrustedFrame(event);
      if (!screenPreview || typeof active !== 'boolean') return;
      menuBar?.setScreenSharing(active);
      if (!active) {
        stopInputStream();
        screenViewerWindow.reset();
      }
    });
    ipcMain.handle('lanvory:open-screen-viewer', (event, id, target) => {
      assertTrustedFrame(event);
      if (!screenPreview || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return false;
      screenViewerWindow.open(window, id, target);
      return true;
    });
    ipcMain.handle('lanvory:screen-preview-release', (event) => {
      assertTrustedFrame(event);
      screenPreview?.release();
    });
    ipcMain.handle('lanvory:screen-preview-select', (event, id) => {
      assertTrustedFrame(event);
      return screenPreview?.select(id) ?? false;
    });
    ipcMain.handle('lanvory:identity', async (event, retry = false) => {
      assertTrustedFrame(event);
      if (typeof retry !== 'boolean') throw new Error('Invalid identity request');
      return daemonStatus(retry);
    });
    ipcMain.handle('lanvory:copy-fingerprint', async (event, expected) => {
      assertTrustedFrame(event);
      if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
      try {
        const { fingerprint } = await readIdentity();
        if (fingerprint !== expected) return false;
        clipboard.writeText(fingerprint);
        return true;
      } catch {
        return false;
      }
    });
    ipcMain.handle('lanvory:copy-pairing-details', async (event, expected) => {
      assertTrustedFrame(event);
      if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
      try {
        const [{ fingerprint }, listener] = await Promise.all([readIdentity(), readListener()]);
        if (fingerprint !== expected || listener?.state !== 'listening' || listener.pairing !== true ||
          typeof listener.endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(listener.endpoint)) return false;
        clipboard.writeText(`Lanvory pairing\nAddress: ${listener.endpoint}\nDevice ID: ${fingerprint}`);
        return true;
      } catch {
        return false;
      }
    });
    ipcMain.handle('lanvory:login-item', (event) => {
      assertTrustedFrame(event);
      return process.platform === 'darwin' && app.isPackaged ? loginItemState() : null;
    });
    ipcMain.handle('lanvory:set-login-item', (event, enabled) => {
      assertTrustedFrame(event);
      if (process.platform !== 'darwin' || !app.isPackaged || typeof enabled !== 'boolean') return null;
      app.setLoginItemSettings({ openAtLogin: enabled });
      return loginItemState();
    });
    ipcMain.handle('lanvory:start-minimized', (event) => {
      assertTrustedFrame(event);
      return process.platform === 'darwin' ? existsSync(profileFlag('start-minimized')) : null;
    });
    ipcMain.handle('lanvory:set-start-minimized', (event, enabled) => {
      assertTrustedFrame(event);
      if (process.platform !== 'darwin' || typeof enabled !== 'boolean') return false;
      return setProfileFlag('start-minimized', enabled);
    });
    ipcMain.handle('lanvory:keep-running', (event) => {
      assertTrustedFrame(event);
      return process.platform === 'darwin' ? keepRunningEnabled() : null;
    });
    ipcMain.handle('lanvory:set-keep-running', (event, enabled) => {
      assertTrustedFrame(event);
      if (process.platform !== 'darwin' || typeof enabled !== 'boolean') return false;
      return setProfileFlag('disable-background', !enabled);
    });
    ipcMain.handle('lanvory:show-menu-bar', (event) => {
      assertTrustedFrame(event);
      return process.platform === 'darwin' ? menuBarIconEnabled() : null;
    });
    ipcMain.handle('lanvory:set-show-menu-bar', (event, enabled) => {
      assertTrustedFrame(event);
      if (process.platform !== 'darwin' || typeof enabled !== 'boolean') return false;
      const saved = setProfileFlag('hide-menu-bar', !enabled);
      if (!saved) return false;
      if (enabled) {
        initMenuBar();
        void daemonStatus(true);
      } else {
        menuBar?.destroy();
        menuBar = undefined;
      }
      return true;
    });
    ipcMain.handle('lanvory:pairing-alerts', (event) => {
      assertTrustedFrame(event);
      return menuBar && Notification.isSupported() ? pairingAlertsEnabled() : null;
    });
    ipcMain.handle('lanvory:set-pairing-alerts', (event, enabled) => {
      assertTrustedFrame(event);
      if (!menuBar || !Notification.isSupported() || typeof enabled !== 'boolean') return false;
      const saved = setProfileFlag('mute-pairing-notifications', !enabled);
      if (saved && !enabled) pairingNotification?.close();
      return saved;
    });
    ipcMain.handle('lanvory:rename-device', async (event, name) => {
      assertTrustedFrame(event);
      if (typeof name !== 'string' || Buffer.byteLength(name) > 63 || !name.trim()
        || /[\p{Cc}\p{Cf}]/u.test(name)) return null;
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['identity', 'rename', name], {
          timeout: 4000, maxBuffer: 4096,
        });
        return JSON.parse(stdout);
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:interfaces', async (event) => {
      assertTrustedFrame(event);
      try { return await readInterfaces(); } catch { return null; }
    });
    ipcMain.handle('lanvory:listener-status', async (event) => {
      assertTrustedFrame(event);
      try {
        return await readListener();
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:copy-lan-address', async (event, expected) => {
      assertTrustedFrame(event);
      if (typeof expected !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(expected)) return false;
      try {
        const listener = await readListener();
        if (listener?.state !== 'listening' || listener.endpoint !== expected) return false;
        clipboard.writeText(listener.endpoint);
        return true;
      } catch {
        return false;
      }
    });
    ipcMain.handle('lanvory:copy-network-report', async (event) => {
      assertTrustedFrame(event);
      const [identity, interfaces, listener] = await Promise.all([
        readIdentity().catch(() => null),
        readInterfaces().catch(() => null),
        readListener().catch(() => null),
      ]);
      const lan = ['local-only', 'stopped', 'listening'].includes(listener?.state) ? listener.state : 'unavailable';
      const build = identity?.daemonVersion;
      const adapters = Array.isArray(interfaces) ? interfaces : null;
      try {
        clipboard.writeText([
          'Lanvory network diagnostics',
          `Platform: ${process.platform} ${process.arch}`,
          `Application version: ${app.getVersion()}`,
          `Daemon build: ${typeof build === 'string' && /^(?:development|\d{1,8}\.\d{1,8}\.\d{1,8})$/.test(build) ? build : 'unavailable'}`,
          `Protocol version: ${Number.isSafeInteger(identity?.protocolVersion) ? identity.protocolVersion : 'unavailable'}`,
          `LAN listener: ${lan}`,
          `Network adapters: ${adapters?.length ?? 'unavailable'}`,
          `Approved adapters: ${adapters?.filter((adapter) => adapter?.approved === true).length ?? 'unavailable'}`,
        ].join('\n'));
        return true;
      } catch {
        return false;
      }
    });
    ipcMain.handle('lanvory:set-listener', async (event, action, adapter, bind, pairing) => {
      assertTrustedFrame(event);
      const args = ['network', 'listener'];
      if (action === 'stop') {
        browserAccess.stop();
        args.push('stop');
      } else if (action === 'start' && typeof adapter === 'string' && /^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          && typeof bind === 'string' && /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(bind)
          && typeof pairing === 'boolean') {
        args.push('start', adapter, bind);
        if (!pairing) args.push('--no-pairing');
      } else {
        return null;
      }
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), args, { timeout: 4000, maxBuffer: 4096 });
        const listener = JSON.parse(stdout);
        menuBar?.setLocalNetwork(listener?.state === 'listening');
        return listener;
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:check-scope', async (event, adapter, address) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof address !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(address)) return null;
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['network', 'check', adapter, address],
          { timeout: 4000, maxBuffer: 4096 });
        return JSON.parse(stdout);
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:interface-approval', async (event, adapter, approved) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof approved !== 'boolean') return false;
      if (!approved) browserAccess.stop();
      return exec(path.join(bundle, 'lanvory'), ['network', approved ? 'approve' : 'revoke', adapter], {
        timeout: 4000, maxBuffer: 4096,
      }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:discover', async (event) => {
      assertTrustedFrame(event);
      discoveryRequest ??= exec(path.join(bundle, 'lanvory'), ['discover'], {
        timeout: 4000,
        maxBuffer: 65536,
      }).then(({ stdout }) => JSON.parse(stdout)).catch(() => null).finally(() => {
        discoveryRequest = undefined;
      });
      return discoveryRequest;
    });
    ipcMain.handle('lanvory:discover-resolve', async (event, adapter, name) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
        || typeof name !== 'string' || !name || Buffer.byteLength(name) > 63 || /[\p{Cc}\p{Cf}]/u.test(name)) return null;
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['discover', 'resolve', adapter, name, 'tcp'],
          { timeout: 6000, maxBuffer: 65536 });
        return JSON.parse(stdout);
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:probe-peer', async (event, adapter, endpoint) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)) return null;
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['peer', 'probe', adapter, endpoint],
          { timeout: 5000, maxBuffer: 4096 });
        const pin = JSON.parse(stdout);
        return typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin) ? pin : null;
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:match-trusted-peer', async (event, adapter, endpoint) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)) return null;
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['peer', 'match-trusted', adapter, endpoint],
          { timeout: 4000, maxBuffer: 4096 });
        const pin = JSON.parse(stdout);
        return typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin) ? pin : null;
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:trusted-peers', async (event) => {
      assertTrustedFrame(event);
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['peer', 'trusted'], {
          timeout: 4000, maxBuffer: 65536,
        });
        return JSON.parse(stdout);
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:pairing-requests', (event) => {
      assertTrustedFrame(event);
      return readPairingRequests();
    });
    ipcMain.handle('lanvory:pairing-start', async (event, adapter, endpoint, pin) => {
      assertTrustedFrame(event);
      if (activePair || typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
        || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
        || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)) return 'failed';
      const controller = new AbortController();
      activePair = controller;
      try {
        await exec(path.join(bundle, 'lanvory'), ['peer', 'pair', adapter, endpoint, pin],
          { signal: controller.signal, timeout: 68000, maxBuffer: 4096 });
        return 'paired';
      } catch {
        return controller.signal.aborted ? 'cancelled' : 'failed';
      } finally {
        activePair = undefined;
      }
    });
    ipcMain.handle('lanvory:pairing-cancel', (event) => {
      assertTrustedFrame(event);
      activePair?.abort();
    });
    ipcMain.handle('lanvory:pairing-decision', (event, id, approve, code) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || typeof approve !== 'boolean') return false;
      const args = ['pairing', approve ? 'approve' : 'decline', id];
      if (approve) {
        if (typeof code !== 'string' || !/^(?:[a-fA-F0-9]{8}-){3}[a-fA-F0-9]{8}$|^[a-fA-F0-9]{32}$/.test(code)) return false;
        args.push(code);
      }
      return exec(path.join(bundle, 'lanvory'), args, { timeout: 4000, maxBuffer: 4096 }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:update-trust', async (event, operation, fingerprint, adapter, endpoint) => {
      assertTrustedFrame(event);
      if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/i.test(fingerprint)) return false;
      let args;
      if (operation === 'revoke' && adapter === undefined && endpoint === undefined) {
        args = ['peer', 'revoke', fingerprint];
      } else if (operation === 'trust' && typeof adapter === 'string' && /^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          && typeof endpoint === 'string' && /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)) {
        args = ['peer', 'trust', adapter, endpoint, fingerprint];
      } else {
        return false;
      }
      if (trustRequest) return false;
      trustRequest = exec(path.join(bundle, 'lanvory'), args, {
        timeout: 4000, maxBuffer: 4096,
      }).then(() => true, () => false).finally(() => {
        trustRequest = undefined;
      });
      return trustRequest;
    });
    ipcMain.handle('lanvory:open-notices', async (event) => {
      assertTrustedFrame(event);
      if (!app.isPackaged) return 'unavailable';
      try {
        const notices = path.join(process.resourcesPath, 'Notices');
        if (!lstatSync(notices).isDirectory()) return 'failed';
        return await shell.openPath(notices) === '' ? 'opened' : 'failed';
      } catch {
        return 'failed';
      }
    });
    ipcMain.handle('lanvory:open-tunnel-url', async (event, endpoint) => {
      assertTrustedFrame(event);
      if (typeof endpoint !== 'string') return false;
      const match = endpoint.trim().replace(/^https?:\/\//, '').match(/^(127\.0\.0\.1|localhost):([0-9]{1,5})$/);
      if (!match) return false;
      const port = parseInt(match[2], 10);
      if (port < 1 || port > 65535) return false;
      try {
        await shell.openExternal(`http://127.0.0.1:${port}`);
        return true;
      } catch {
        return false;
      }
    });
    ipcMain.handle('lanvory:open-inbox', async (event) => {
      assertTrustedFrame(event);
      const state = process.env.LANVORY_STATE_DIR || path.join(app.getPath('home'), '.lanvory');
      if (!path.isAbsolute(state)) return 'failed';
      const inbox = path.join(state, 'inbox');
      try {
        for (const directory of [state, inbox]) {
          const info = lstatSync(directory);
          if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || info.uid !== process.geteuid?.()) return 'failed';
        }
        return await shell.openPath(inbox) === '' ? 'opened' : 'failed';
      } catch (error) {
        return error.code === 'ENOENT' ? 'missing' : 'failed';
      }
    });
    ipcMain.handle('lanvory:reveal-inbox-file', async (event, fileName) => {
      assertTrustedFrame(event);
      if (typeof fileName !== 'string' || !fileName.trim()) return 'failed';
      const base = path.basename(fileName.trim());
      if (!base || base === '.' || base === '..' || base !== fileName.trim()) return 'failed';
      const state = process.env.LANVORY_STATE_DIR || path.join(app.getPath('home'), '.lanvory');
      if (!path.isAbsolute(state)) return 'failed';
      const inbox = path.join(state, 'inbox');
      const target = path.join(inbox, base);
      try {
        for (const directory of [state, inbox]) {
          const info = lstatSync(directory);
          if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || info.uid !== process.geteuid?.()) return 'failed';
        }
        const fileInfo = lstatSync(target);
        if (!fileInfo.isFile()) return 'missing';
        shell.showItemInFolder(target);
        return 'opened';
      } catch (error) {
        return error.code === 'ENOENT' ? 'missing' : 'failed';
      }
    });
    ipcMain.handle('lanvory:permission-activity', async (event) => {
      assertTrustedFrame(event);
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['permissions', 'audit'], { timeout: 4000, maxBuffer: 65536 });
        return JSON.parse(stdout);
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:clear-permission-activity', async (event) => {
      assertTrustedFrame(event);
      try {
        await exec(path.join(bundle, 'lanvory'), ['permissions', 'clear-audit'], { timeout: 4000, maxBuffer: 4096 });
        return true;
      } catch {
        return false;
      }
    });
    ipcMain.handle('lanvory:inbox-access', async (event) => {
      assertTrustedFrame(event);
      try {
        const [peers, grants] = await Promise.all([['peer', 'trusted'], ['permissions', 'list']].map(async (args) => {
          const { stdout } = await exec(path.join(bundle, 'lanvory'), args, { timeout: 4000, maxBuffer: 131072 });
          return JSON.parse(stdout);
        }));
        return { peers, grants: grants.filter((grant) => grant.capability === 'file-receive' && grant.resource === 'inbox') };
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:set-inbox-access', (event, fingerprint, allowed, duration = 'until-revoked') => {
      assertTrustedFrame(event);
      if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint) || typeof allowed !== 'boolean') return false;
      const args = permissionArgs(allowed ? 'grant' : 'revoke', fingerprint, 'file-receive', 'inbox', duration);
      if (!args) return false;
      return exec(path.join(bundle, 'lanvory'), args, { timeout: 4000, maxBuffer: 4096 }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:file-snapshot', async (event) => {
      assertTrustedFrame(event);
      fileSnapshot ??= Promise.all(['incoming', 'transfers'].map((action) =>
        exec(path.join(bundle, 'lanvory'), ['files', action], { timeout: 4000, maxBuffer: 65536 })
          .then(({ stdout }) => JSON.parse(stdout))
      )).then(([offers, activity]) => ({ offers, ...activity })).catch(() => null).finally(() => {
        fileSnapshot = undefined;
      });
      return fileSnapshot;
    });
    ipcMain.handle('lanvory:delete-transfer-history', async (event, id) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return false;
      return exec(path.join(bundle, 'lanvory'), ['files', 'remove-history', id],
        { timeout: 4000, maxBuffer: 4096 }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:clear-transfer-history', async (event) => {
      assertTrustedFrame(event);
      return exec(path.join(bundle, 'lanvory'), ['files', 'clear-history'],
        { timeout: 4000, maxBuffer: 4096 }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:decide-file', async (event, id, allow) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || typeof allow !== 'boolean') return false;
      return exec(path.join(bundle, 'lanvory'), ['files', allow ? 'approve' : 'decline', id],
        { timeout: 4000, maxBuffer: 4096 }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:browser-start', async (event, kind, serviceId, durationMinutes) => {
      assertTrustedFrame(event);
      if (!['file', 'screen', 'service'].includes(kind)) return { error: 'Invalid session type.' };
      const minutes = [5, 10, 30, 60, 120].includes(durationMinutes) ? durationMinutes : 10;
      const canStart = () => !stopping && window?.webContents === event.sender;
      let filePath;
      try {
        if (kind === 'screen' && !screenPreview) return { error: 'Screen sharing is unavailable.' };
        if (kind === 'file') {
          if (filePickerOpen) return null;
          filePickerOpen = true;
          try {
            const result = await dialog.showOpenDialog(window, { properties: ['openFile'] });
            if (result.canceled || !canStart()) return null;
            [filePath] = result.filePaths;
            if (!filePath) return null;
          } finally {
            filePickerOpen = false;
          }
        }
        if (kind === 'service' && (typeof serviceId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(serviceId)))
          return { error: 'Choose a registered local HTTP service.' };
        const started = await browserAccess.start(kind, kind === 'service' ? serviceId : filePath, canStart, minutes * 60_000);
        if (kind === 'screen' && started && !started.error) updateBrowserThrottling(true);
        return started;
      } catch (error) {
        return { error: error.code ? 'Could not open a local browser session.' : error.message };
      }
    });
    ipcMain.handle('lanvory:browser-status', (event) => {
      assertTrustedFrame(event);
      const current = browserAccess.status();
      if (!current || current.kind !== 'screen') updateBrowserThrottling(false);
      return current;
    });
    ipcMain.handle('lanvory:browser-stop', (event) => {
      assertTrustedFrame(event);
      updateBrowserThrottling(false);
      browserAccess.stop();
    });
    ipcMain.handle('lanvory:browser-extend', (event, minutes) => {
      assertTrustedFrame(event);
      const add = [5, 10, 30].includes(minutes) ? minutes : 10;
      return browserAccess.extend(add);
    });
    ipcMain.handle('lanvory:browser-viewer', (event, sessionId, id, approve) => {
      assertTrustedFrame(event);
      if (!Number.isSafeInteger(id) || typeof approve !== 'boolean') return null;
      return browserAccess.decide(sessionId, id, approve);
    });
    ipcMain.handle('lanvory:browser-frame', (event, id, bytes) => {
      assertTrustedFrame(event);
      const ok = browserAccess.frame(id, bytes);
      if (!ok) updateBrowserThrottling(false);
      return ok;
    });
    ipcMain.handle('lanvory:browser-signal', (event, sessionId, clientId, payload) => {
      assertTrustedFrame(event);
      return browserAccess.signal(sessionId, clientId, payload);
    });
    ipcMain.handle('lanvory:browser-copy', (event) => {
      assertTrustedFrame(event);
      const session = browserAccess.status();
      if (!session) return false;
      clipboard.writeText(session.url);
      return true;
    });
    ipcMain.handle('lanvory:select-file', async (event) => {
      assertTrustedFrame(event);
      if (activeSend || filePickerOpen) return null;
      filePickerOpen = true;
      try {
        const result = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] });
        if (result.canceled || !result.filePaths.length || !window || event.sender !== window.webContents) return null;
        const paths = result.filePaths.slice(0, 50);
        selectedFiles = paths;
        return paths.length === 1 ? path.basename(paths[0]) : paths.map((filePath) => path.basename(filePath));
      } finally {
        filePickerOpen = false;
      }
    });
    ipcMain.handle('lanvory:select-folder', async (event) => {
      assertTrustedFrame(event);
      if (activeSend || filePickerOpen) return null;
      filePickerOpen = true;
      try {
        const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
        if (result.canceled || !result.filePaths[0] || !window || event.sender !== window.webContents) return null;
        const rootDir = result.filePaths[0];
        const collected = [];
        const walk = (dir) => {
          if (collected.length >= 50) return;
          let entries;
          try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const entry of entries) {
            if (collected.length >= 50) break;
            if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
            const fullPath = path.join(dir, entry.name);
            if (Buffer.byteLength(fullPath) > 1000) continue;
            if (entry.isDirectory()) walk(fullPath);
            else if (entry.isFile()) collected.push(fullPath);
          }
        };
        walk(rootDir);
        if (!collected.length) return null;
        selectedFiles = collected;
        return collected.map((filePath) => path.relative(rootDir, filePath) || path.basename(filePath));
      } finally {
        filePickerOpen = false;
      }
    });
    ipcMain.handle('lanvory:clear-selected-file', (event) => {
      assertTrustedFrame(event);
      if (activeSend || filePickerOpen) return false;
      selectedFiles = [];
      return true;
    });
    ipcMain.handle('lanvory:remove-selected-file', (event, index) => {
      assertTrustedFrame(event);
      if (activeSend || filePickerOpen || typeof index !== 'number' || !Number.isInteger(index)
          || index < 0 || index >= selectedFiles.length) return null;
      selectedFiles = selectedFiles.filter((_, currentIndex) => currentIndex !== index);
      return selectedFiles.map((filePath) => path.basename(filePath));
    });
    ipcMain.handle('lanvory:selected-files', (event) => {
      assertTrustedFrame(event);
      return selectedFiles.map((filePath) => path.basename(filePath));
    });
    ipcMain.handle('lanvory:select-dropped-file', (event, filename) => {
      assertTrustedFrame(event);
      if (activeSend || filePickerOpen || typeof filename !== 'string' || !path.isAbsolute(filename)
          || Buffer.byteLength(filename) > 1000) return null;
      try {
        if (!lstatSync(filename).isFile()) return null;
        selectedFiles = [filename];
        return path.basename(filename);
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:select-dropped-files', (event, filenames) => {
      assertTrustedFrame(event);
      if (activeSend || filePickerOpen || !Array.isArray(filenames) || !filenames.length) return null;
      const valid = [];
      const seen = new Set();
      for (const filename of filenames) {
        if (valid.length >= 50) break;
        if (typeof filename !== 'string' || !path.isAbsolute(filename) || Buffer.byteLength(filename) > 1000 || seen.has(filename)) continue;
        try {
          if (lstatSync(filename).isFile()) {
            seen.add(filename);
            valid.push(filename);
          }
        } catch {
          // Ignore non-regular or unreadable dropped entries.
        }
      }
      if (!valid.length) return null;
      selectedFiles = valid;
      return valid.map((filePath) => path.basename(filePath));
    });
    ipcMain.handle('lanvory:send-file', async (event, adapter, endpoint, pin) => {
      assertTrustedFrame(event);
      if (activeSend || filePickerOpen || !selectedFiles.length || typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)) return 'failed';
      const controller = new AbortController();
      activeSend = controller;
      try {
        const queue = [...selectedFiles];
        for (const filePath of queue) {
          if (controller.signal.aborted) return 'cancelled';
          await exec(path.join(bundle, 'lanvory'), ['files', 'send', adapter, endpoint, pin, filePath],
            { timeout: 245000, maxBuffer: 4096, signal: controller.signal });
          selectedFiles = selectedFiles.filter((item) => item !== filePath);
        }
        return 'completed';
      } catch (err) {
        if (controller.signal.aborted) return 'cancelled';
        const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
        const detail = stderr.split(/\r?\n/).filter(Boolean).pop() ?? '';
        return detail ? `failed:${detail.slice(0, 220)}` : 'failed';
      } finally {
        activeSend = undefined;
      }
    });
    ipcMain.handle('lanvory:cancel-file-send', (event) => {
      assertTrustedFrame(event);
      activeSend?.abort();
    });
    ipcMain.handle('lanvory:ping-peer', async (event, adapter, endpoint, pin) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)) {
        return { verified: false, error: 'Invalid adapter, endpoint, or device ID.' };
      }
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['peer', 'ping', adapter, endpoint, pin, '--json'],
          { timeout: 7000, maxBuffer: 4096 });
        const parsed = JSON.parse(stdout);
        return { verified: Boolean(parsed.verified), latencyMs: typeof parsed.latencyMs === 'number' ? parsed.latencyMs : undefined };
      } catch (err) {
        const detail = typeof err?.stderr === 'string' && err.stderr.trim() ? err.stderr.trim().replace(/^lanvory:\s*/, '') : 'Peer unreachable or verification failed.';
        return { verified: false, error: detail };
      }
    });
    ipcMain.handle('lanvory:clipboard-state', async (event) => {
      assertTrustedFrame(event);
      return exec(path.join(bundle, 'lanvory'), ['clipboard', 'status'], { timeout: 3000, maxBuffer: 131072 })
        .then(({ stdout }) => JSON.parse(stdout), () => null);
    });
    ipcMain.handle('lanvory:clipboard-access', async (event) => {
      assertTrustedFrame(event);
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['permissions', 'list'], { timeout: 4000, maxBuffer: 131072 });
        const grants = JSON.parse(stdout);
        return Array.isArray(grants)
          ? grants
              .filter((grant) => grant?.capability === 'clipboard-share' && grant?.resource === 'clipboard' && typeof grant?.fingerprint === 'string')
              .map((grant) => grant.fingerprint)
          : [];
      } catch {
        return null;
      }
    });
    ipcMain.handle('lanvory:clipboard-policy', async (event, enabled) => {
      assertTrustedFrame(event);
      if (typeof enabled !== 'boolean') return null;
      return exec(path.join(bundle, 'lanvory'), ['clipboard', enabled ? 'enable' : 'disable'], { timeout: 3000, maxBuffer: 131072 })
        .then(({ stdout }) => JSON.parse(stdout), () => null);
    });
    ipcMain.handle('lanvory:set-clipboard-access', async (event, fingerprint, allowed, duration) => {
      assertTrustedFrame(event);
      if (typeof fingerprint !== 'string' || !/^[a-fA-F0-9]{64}$/.test(fingerprint) || typeof allowed !== 'boolean') return false;
      return exec(path.join(bundle, 'lanvory'), permissionArgs(allowed ? 'grant' : 'revoke', fingerprint, 'clipboard-share', 'clipboard', duration),
        { timeout: 4000, maxBuffer: 4096 }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:clipboard-clear', async (event) => {
      assertTrustedFrame(event);
      return exec(path.join(bundle, 'lanvory'), ['clipboard', 'clear'], { timeout: 3000, maxBuffer: 4096 })
        .then(() => true, () => false);
    });
    ipcMain.handle('lanvory:clipboard-send', async (event, adapter, endpoint, pin, text) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)) {
        return { ok: false, error: 'Invalid adapter, endpoint, or peer ID.' };
      }
      const payload = typeof text === 'string' && text.length ? text : clipboard.readText();
      if (!payload || Buffer.byteLength(payload, 'utf8') > 65536) {
        return { ok: false, error: 'Clipboard text must be between 1 byte and 64 KiB.' };
      }
      try {
        await exec(path.join(bundle, 'lanvory'), ['clipboard', 'send', adapter, endpoint, pin, payload], { timeout: 4000, maxBuffer: 4096 });
        return { ok: true };
      } catch (err) {
        const raw = typeof err?.stderr === 'string' && err.stderr.trim() ? err.stderr.trim().replace(/^lanvory:\s*/, '') : '';
        const lower = raw.toLocaleLowerCase();
        if (lower.includes('no application protocol')) {
          return {
            ok: false,
            error: 'The receiving device has not enabled Shared clipboard yet. Turn on Enable shared clipboard on that device and try again.',
          };
        }
        if (lower.includes('declined or disabled') || lower.includes('502 bad gateway')) {
          return {
            ok: false,
            error: 'The peer did not accept the clipboard snippet. Ensure Shared clipboard is enabled and this device is allowed on the receiving device.',
          };
        }
        if (lower.includes('not granted')) {
          return {
            ok: false,
            error: 'Grant clipboard sharing permission for this peer first, then try again.',
          };
        }
        return { ok: false, error: raw || 'Clipboard send failed.' };
      }
    });
    ipcMain.handle('lanvory:clipboard-copy-latest', (event, text) => {
      assertTrustedFrame(event);
      if (typeof text !== 'string' || !text.length || Buffer.byteLength(text, 'utf8') > 65536) return false;
      clipboard.writeText(text);
      return true;
    });
    ipcMain.handle('lanvory:sync-folders', async (event) => {
      assertTrustedFrame(event);
      return exec(path.join(bundle, 'lanvory'), ['sync', 'list'], { timeout: 4000, maxBuffer: 131072 })
        .then(({ stdout }) => JSON.parse(stdout), () => null);
    });
    ipcMain.handle('lanvory:sync-pick-dir', async (event) => {
      assertTrustedFrame(event);
      if (filePickerOpen) return null;
      filePickerOpen = true;
      try {
        const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
        if (result.canceled || !result.filePaths[0] || !window || event.sender !== window.webContents) return null;
        return result.filePaths[0];
      } finally {
        filePickerOpen = false;
      }
    });
    ipcMain.handle('lanvory:sync-add', async (event, id, folderPath, mode) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)
          || typeof folderPath !== 'string' || !path.isAbsolute(folderPath)
          || !['send-only', 'receive-only', 'bidirectional'].includes(mode)) {
        return { error: 'Enter a valid lowercase folder ID and directory path.' };
      }
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), ['sync', 'add', id, folderPath, mode], { timeout: 4000, maxBuffer: 131072 });
        return JSON.parse(stdout);
      } catch (err) {
        const detail = typeof err?.stderr === 'string' && err.stderr.trim() ? err.stderr.trim().replace(/^lanvory:\s*/, '') : 'Unable to register sync folder.';
        return { error: detail };
      }
    });
    ipcMain.handle('lanvory:sync-remove', async (event, id) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) return false;
      return exec(path.join(bundle, 'lanvory'), ['sync', 'remove', id], { timeout: 4000, maxBuffer: 4096 })
        .then(() => true, () => false);
    });
    ipcMain.handle('lanvory:sync-scan', async (event, id) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) return null;
      return exec(path.join(bundle, 'lanvory'), ['sync', 'scan', id], { timeout: 10000, maxBuffer: 524288 })
        .then(({ stdout }) => JSON.parse(stdout), () => null);
    });
    ipcMain.handle('lanvory:sync-pause', async (event, id, paused) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || typeof paused !== 'boolean') return null;
      return exec(path.join(bundle, 'lanvory'), ['sync', paused ? 'pause' : 'resume', id], { timeout: 4000, maxBuffer: 131072 })
        .then(({ stdout }) => JSON.parse(stdout), () => null);
    });
    ipcMain.handle('lanvory:set-sync-access', async (event, fingerprint, folderId, allowed) => {
      assertTrustedFrame(event);
      if (typeof fingerprint !== 'string' || !/^[a-fA-F0-9]{64}$/.test(fingerprint)
          || typeof folderId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(folderId)
          || typeof allowed !== 'boolean') return false;
      return exec(path.join(bundle, 'lanvory'), permissionArgs(allowed ? 'grant' : 'revoke', fingerprint, 'folder-sync', folderId, 'until-revoked'),
        { timeout: 4000, maxBuffer: 4096 }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:sync-run', async (event, id, adapter, endpoint, pin, peerLabel) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)
          || typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)) {
        return { error: 'Invalid folder ID, adapter, endpoint, or device ID.' };
      }
      const args = ['sync', 'run', id, adapter, endpoint, pin];
      if (typeof peerLabel === 'string' && peerLabel.trim()) {
        args.push(peerLabel.trim().slice(0, 48));
      }
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), args, { timeout: 125000, maxBuffer: 524288 });
        return JSON.parse(stdout);
      } catch (err) {
        const detail = typeof err?.stderr === 'string' && err.stderr.trim()
          ? err.stderr.trim().replace(/^lanvory:\s*/, '')
          : 'Unable to sync folder with peer.';
        return { error: detail };
      }
    });
    ipcMain.handle('lanvory:mount-exports', async (event) => {
      assertTrustedFrame(event);
      return exec(path.join(bundle, 'lanvory'), ['mounts', 'exports'], { timeout: 4000, maxBuffer: 131072 })
        .then(({ stdout }) => JSON.parse(stdout), () => null);
    });
    ipcMain.handle('lanvory:mount-export', async (event, id, folderPath, readOnly) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)
          || typeof folderPath !== 'string' || !path.isAbsolute(folderPath)
          || typeof readOnly !== 'boolean') {
        return { error: 'Invalid mount ID, folder path, or access mode.' };
      }
      const args = ['mounts', 'export', id, folderPath];
      if (!readOnly) args.push('--rw');
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), args, { timeout: 4000, maxBuffer: 65536 });
        return JSON.parse(stdout);
      } catch (err) {
        const detail = typeof err?.stderr === 'string' && err.stderr.trim()
          ? err.stderr.trim().replace(/^lanvory:\s*/, '')
          : 'Unable to export folder for live mount.';
        return { error: detail };
      }
    });
    ipcMain.handle('lanvory:mount-unexport', async (event, id) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) return false;
      return exec(path.join(bundle, 'lanvory'), ['mounts', 'unexport', id], { timeout: 4000, maxBuffer: 4096 })
        .then(() => true, () => false);
    });
    ipcMain.handle('lanvory:set-mount-access', async (event, fingerprint, mountId, allowed) => {
      assertTrustedFrame(event);
      if (typeof fingerprint !== 'string' || !/^[a-fA-F0-9]{64}$/.test(fingerprint)
          || typeof mountId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(mountId)
          || typeof allowed !== 'boolean') return false;
      return exec(path.join(bundle, 'lanvory'), permissionArgs(allowed ? 'grant' : 'revoke', fingerprint, 'folder-mount', mountId, 'until-revoked'),
        { timeout: 4000, maxBuffer: 4096 }).then(() => true, () => false);
    });
    ipcMain.handle('lanvory:mounts', async (event) => {
      assertTrustedFrame(event);
      return exec(path.join(bundle, 'lanvory'), ['mounts', 'list'], { timeout: 4000, maxBuffer: 131072 })
        .then(({ stdout }) => JSON.parse(stdout), () => null);
    });
    ipcMain.handle('lanvory:mount-open', async (event, adapter, endpoint, pin, remoteId, mountPoint) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)
          || typeof remoteId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(remoteId)) {
        return { error: 'Invalid adapter, endpoint, device ID, or remote mount ID.' };
      }
      const args = ['mounts', 'open', adapter, endpoint, pin, remoteId];
      if (typeof mountPoint === 'string' && mountPoint.trim() && path.isAbsolute(mountPoint.trim())) {
        args.push(mountPoint.trim());
      }
      try {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), args, { timeout: 15000, maxBuffer: 131072 });
        return JSON.parse(stdout);
      } catch (err) {
        const detail = typeof err?.stderr === 'string' && err.stderr.trim()
          ? err.stderr.trim().replace(/^lanvory:\s*/, '')
          : 'Unable to open live mount.';
        return { error: detail };
      }
    });
    ipcMain.handle('lanvory:mount-close', async (event, id) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return false;
      return exec(path.join(bundle, 'lanvory'), ['mounts', 'close', id], { timeout: 8000, maxBuffer: 4096 })
        .then(() => true, () => false);
    });
    ipcMain.handle('lanvory:mount-open-finder', async (event, target) => {
      assertTrustedFrame(event);
      if (typeof target !== 'string' || !target.trim()) return false;
      const trimmed = target.trim();
      if (/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/$/.test(trimmed)) {
        await shell.openExternal(trimmed);
        return true;
      }
      if (path.isAbsolute(trimmed)) {
        const err = await shell.openPath(trimmed);
        return err === '';
      }
      return false;
    });

    function friendlyDaemonError(raw) {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text) return 'Operation failed.';
      const lower = text.toLowerCase();
      if (lower.includes('canceled by remote with error code 1') || lower.includes('application error 0x1')) {
        return 'The other device rejected the connection (it may not trust this device yet, or its permission/network changed). Check Paired Devices on both devices and re-enable LAN on the other device.';
      }
      if (lower.includes('unexpected eof')) {
        return 'The connection closed unexpectedly. Make sure Lanvory is open on the other device on the same Wi-Fi, then scan in Devices to refresh its IP address.';
      }
      if (lower.includes('no recent network activity') || lower.includes('i/o timeout') || lower.includes('deadline exceeded') || lower.includes('connection refused')) {
        return 'Could not reach the other device at that address. Make sure Lanvory is open on both devices on the same Wi-Fi, then scan in Devices to refresh its IP address.';
      }
      if (lower.includes('permission denied') || lower.includes('unauthorized')) {
        return 'Permission denied by the other device. Ask the owner to grant access for this device.';
      }
      if (lower.includes('interface is unavailable or ineligible')) {
        return 'The selected network adapter is not active or approved. Open Network to enable Local Network or choose an active adapter.';
      }
      return text;
    }

    function requestDaemon(method, routePath, payload, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const stateDir = process.env.LANVORY_STATE_DIR || path.join(app.getPath('home'), '.lanvory');
        const body = payload !== undefined ? JSON.stringify(payload) : null;
        const req = http.request({
          socketPath: path.join(stateDir, 'daemon.sock'),
          path: routePath,
          method,
          timeout: timeoutMs,
          headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode >= 400) {
              reject(new Error(friendlyDaemonError(text.trim() || `Daemon HTTP ${res.statusCode}`)));
              return;
            }
            if (!text.trim()) {
              resolve(null);
              return;
            }
            try {
              resolve(JSON.parse(text));
            } catch {
              resolve(text);
            }
          });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('Daemon request timed out')); });
        if (body) req.write(body);
        req.end();
      });
    }

    ipcMain.handle('lanvory:activity-snapshot', (event) => {
      assertTrustedFrame(event);
      return requestDaemon('GET', '/v1/activity', undefined, 4000);
    });
    ipcMain.handle('lanvory:activity-latency', (event, adapter, endpoint, pin) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || typeof endpoint !== 'string' || typeof pin !== 'string'
          || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || !/^[a-fA-F0-9]{64}$/.test(pin)) {
        return { verified: false };
      }
      const query = new URLSearchParams({ interface: adapter, endpoint, fingerprint: pin });
      return requestDaemon('POST', `/v1/activity/latency?${query}`, undefined, 7000)
        .catch(() => ({ verified: false }));
    });

    ipcMain.handle('lanvory:mount-discover', async (event, adapter, endpoint, pin) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)) {
        return { error: 'Invalid adapter, endpoint, or peer ID.' };
      }
      return requestDaemon('POST', '/v1/mounts/discover', { interface: adapter, endpoint, fingerprint: pin })
        .catch((err) => ({ error: err?.message || 'Unable to discover remote resources.' }));
    });

    ipcMain.handle('lanvory:sync-discover', async (event, adapter, endpoint, pin) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)) {
        return { error: 'Invalid adapter, endpoint, or peer ID.' };
      }
      return requestDaemon('POST', '/v1/sync/discover', { interface: adapter, endpoint, fingerprint: pin })
        .catch((err) => ({ error: err?.message || 'Unable to discover shared sync folders.' }));
    });

    ipcMain.handle('lanvory:service-discover', async (event, adapter, endpoint, pin) => {
      assertTrustedFrame(event);
      if (typeof adapter !== 'string' || !/^[a-zA-Z0-9_.-]{1,32}$/.test(adapter)
          || typeof endpoint !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/.test(endpoint)
          || typeof pin !== 'string' || !/^[a-fA-F0-9]{64}$/.test(pin)) {
        return { error: 'Invalid adapter, endpoint, or peer ID.' };
      }
      return requestDaemon('POST', '/v1/services/discover', { interface: adapter, endpoint, fingerprint: pin })
        .catch((err) => ({ error: err?.message || 'Unable to discover shared services.' }));
    });

    ipcMain.handle('lanvory:mount-native', async (event, id, mountPoint) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
        return { error: 'Invalid resource session ID.' };
      }
      const payload = typeof mountPoint === 'string' && path.isAbsolute(mountPoint.trim()) ? { mountPoint: mountPoint.trim() } : {};
      return requestDaemon('POST', `/v1/mounts/${encodeURIComponent(id)}/native`, payload)
        .catch((err) => ({ error: err?.message || 'Unable to mount in Finder.' }));
    });

    ipcMain.handle('lanvory:mount-browse', async (event, id, subPath) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
        return { error: 'Invalid resource session ID.' };
      }
      const cleanPath = typeof subPath === 'string' && subPath.trim() ? subPath.trim() : '/';
      return requestDaemon('GET', `/v1/mounts/${encodeURIComponent(id)}/browse?path=${encodeURIComponent(cleanPath)}`)
        .catch((err) => ({ error: err?.message || 'Unable to browse remote directory.' }));
    });

    ipcMain.handle('lanvory:mount-stream', async (event, id, filePath, offset, length, etag) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)
          || typeof filePath !== 'string' || !filePath.trim()) {
        return { error: 'Invalid resource session or file path.' };
      }
      const off = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
      const len = Number.isFinite(length) && length > 0 ? Math.floor(length) : 65536;
      const q = new URLSearchParams({ path: filePath.trim(), offset: String(off), length: String(len) });
      if (typeof etag === 'string' && etag) q.set('etag', etag);
      return requestDaemon('GET', `/v1/mounts/${encodeURIComponent(id)}/stream?${q.toString()}`)
        .catch((err) => ({ error: err?.message || 'Unable to stream remote file.' }));
    });

    ipcMain.handle('lanvory:mount-mkdir', async (event, id, dirPath) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || typeof dirPath !== 'string' || !dirPath.trim()) {
        return { ok: false, error: 'Invalid directory path.' };
      }
      return requestDaemon('POST', `/v1/mounts/${encodeURIComponent(id)}/mkdir`, { path: dirPath.trim() })
        .then(() => ({ ok: true }), (err) => ({ ok: false, error: err?.message || 'Unable to create directory.' }));
    });

    ipcMain.handle('lanvory:mount-delete-entry', async (event, id, targetPath) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || typeof targetPath !== 'string' || !targetPath.trim()) {
        return { ok: false, error: 'Invalid target path.' };
      }
      return requestDaemon('DELETE', `/v1/mounts/session/${encodeURIComponent(id)}/entry?path=${encodeURIComponent(targetPath.trim())}`)
        .then(() => ({ ok: true }), (err) => ({ ok: false, error: err?.message || 'Unable to delete entry.' }));
    });

    ipcMain.handle('lanvory:mount-rename', async (event, id, oldPath, newPath) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)
          || typeof oldPath !== 'string' || !oldPath.trim()
          || typeof newPath !== 'string' || !newPath.trim()) {
        return { ok: false, error: 'Invalid rename paths.' };
      }
      return requestDaemon('POST', `/v1/mounts/${encodeURIComponent(id)}/rename`, { path: oldPath.trim(), newPath: newPath.trim() })
        .then(() => ({ ok: true }), (err) => ({ ok: false, error: err?.message || 'Unable to rename entry.' }));
    });

    ipcMain.handle('lanvory:mount-write', async (event, id, filePath, content) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)
          || typeof filePath !== 'string' || !filePath.trim()
          || typeof content !== 'string') {
        return { ok: false, error: 'Invalid file write payload.' };
      }
      return requestDaemon('POST', `/v1/mounts/${encodeURIComponent(id)}/write`, {
        path: filePath.trim(),
        content,
      }).then(() => ({ ok: true }), (err) => ({ ok: false, error: err?.message || 'Unable to write file.' }));
    });

    ipcMain.handle('lanvory:mount-events', async (event, id, since) => {
      assertTrustedFrame(event);
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
        return { error: 'Invalid resource session ID.' };
      }
      const seq = Number.isFinite(since) && since >= 0 ? Math.floor(since) : 0;
      return requestDaemon('GET', `/v1/mounts/${encodeURIComponent(id)}/events?since=${seq}`)
        .catch((err) => ({ error: err?.message || 'Unable to fetch resource events.' }));
    });

    ipcMain.handle('lanvory:nearby-status', async (event) => {
      assertTrustedFrame(event);
      return requestDaemon('GET', '/v1/nearby/status').catch(() => null);
    });

    ipcMain.handle('lanvory:nearby-advertise', async (event, enabled) => {
      assertTrustedFrame(event);
      return requestDaemon('POST', '/v1/nearby/advertise', { enabled: enabled === true })
        .catch((err) => ({ error: err?.message || 'Unable to update BLE advertising.' }));
    });

    ipcMain.handle('lanvory:nearby-scan', async (event) => {
      assertTrustedFrame(event);
      return requestDaemon('POST', '/v1/nearby/scan', { durationMs: 2200 }, 18000)
        .catch((err) => ({ error: err?.message || 'Unable to scan nearby BLE devices.' }));
    });

    ipcMain.handle('lanvory:nearby-connect', async (event, serviceName) => {
      assertTrustedFrame(event);
      if (typeof serviceName !== 'string' || !serviceName.trim()) {
        return { error: 'Invalid nearby service name.' };
      }
      return requestDaemon('POST', '/v1/nearby/connect', { serviceName: serviceName.trim() }, 18000)
        .catch((err) => ({ error: err?.message || 'Unable to open Wi-Fi P2P channel.' }));
    });

    ipcMain.handle('lanvory:nearby-pair', async (event, endpoint, fingerprint) => {
      assertTrustedFrame(event);
      if (typeof endpoint !== 'string' || !/^127\.0\.0\.1:[0-9]{1,5}$/.test(endpoint)
          || typeof fingerprint !== 'string' || !/^[a-fA-F0-9]{64}$/.test(fingerprint)) {
        return { ok: false, error: 'Invalid P2P endpoint or peer fingerprint.' };
      }
      return requestDaemon('POST', '/v1/nearby/pair', { endpoint, fingerprint }, 68000)
        .then(() => ({ ok: true }), (err) => ({ ok: false, error: err?.message || 'Unable to pair over Wi-Fi P2P.' }));
    });
    ipcMain.handle('lanvory:service-snapshot', async (event) => {
      assertTrustedFrame(event);
      const commands = [['services', 'list'], ['tunnels', 'list'], ['permissions', 'list'], ['peer', 'trusted']];
      serviceSnapshot ??= Promise.all(commands.map(async (args) => {
        const { stdout } = await exec(path.join(bundle, 'lanvory'), args, { timeout: 4000, maxBuffer: 131072 });
        return JSON.parse(stdout);
      })).then(([services, tunnels, grants, peers]) => ({ services, tunnels, grants, peers })).catch(() => null).finally(() => {
        serviceSnapshot = undefined;
      });
      return serviceSnapshot;
    });
    ipcMain.handle('lanvory:service-action', async (event, action, input) => {
      assertTrustedFrame(event);
      if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid service action payload.' };
      const { id, target, bind, adapter, endpoint, fingerprint, duration } = input;
      const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
      const serviceID = matches(id, /^[a-z0-9][a-z0-9_-]{0,63}$/);
      const pin = matches(fingerprint, /^[a-fA-F0-9]{64}$/);
      const loopback = (value) => matches(value, /^(?:127(?:\.[0-9]{1,3}){3}|\[::1\]):[0-9]{1,5}$/);
      let args;
      if (action === 'share' && serviceID && loopback(target)) {
        args = ['services', 'share', id, target];
      } else if (action === 'remove' && serviceID) {
        args = ['services', 'remove', id];
      } else if ((action === 'grant' || action === 'revoke') && serviceID && pin) {
        args = permissionArgs(action, fingerprint, 'service-connect', id, duration);
        if (!args) return { ok: false, error: 'Invalid permission duration.' };
      } else if (action === 'open' && serviceID && pin && (bind === '' || loopback(bind)) &&
        matches(adapter, /^[a-zA-Z0-9_.-]{1,32}$/) && matches(endpoint, /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$/)) {
        args = ['tunnels', 'open', adapter, endpoint, fingerprint, id, bind || '127.0.0.1:0'];
      } else if (action === 'stop' && matches(id, /^[a-f0-9]{32}$/)) {
        args = ['tunnels', 'stop', id];
      } else {
        return { ok: false, error: 'Invalid service parameters. Check the service name, local address, or peer selection.' };
      }
      return exec(path.join(bundle, 'lanvory'), args, { timeout: 12000, maxBuffer: 4096 }).then(
        () => ({ ok: true }),
        (err) => {
          const detail = typeof err?.stderr === 'string' && err.stderr.trim()
            ? err.stderr.trim().replace(/^lanvory:\s*/, '')
            : err?.message || 'Service action failed.';
          return { ok: false, error: friendlyDaemonError(detail) };
        },
      );
    });
    ready = true;
    if (process.platform === 'darwin') {
      if (menuBarIconEnabled()) {
        initMenuBar();
      }
      if (menuBar || keepRunningEnabled()) backgroundCheck = setInterval(() => {
        if (window?.isVisible() && !window.isMinimized()) return;
        void daemonStatus();
        if (Notification.isSupported()) {
          void exec(path.join(bundle, 'lanvory'), ['screen-signaling', 'pending'], { timeout: 3500, maxBuffer: 16384 })
            .then(({ stdout }) => JSON.parse(stdout))
            .then((invites) => {
              if (stopping || (window?.isVisible() && !window.isMinimized()) || !Array.isArray(invites)) return;
              const invite = invites.find((item) => /^[a-f0-9]{32}$/.test(item?.id ?? '')
                && Date.parse(item.expiresAt) > Date.now());
              if (!invite || invite.id === notifiedScreenInvite) return;
              notifiedScreenInvite = invite.id;
              const notice = new Notification({
                title: 'Lanvory screen sharing invitation',
                body: 'Open Lanvory to review the invitation.',
              });
              notice.once('click', () => {
                openWindow();
                window?.webContents.send('lanvory:navigate', 'Screen Sharing');
              });
              notice.show();
            }).catch(() => {});
        }
        if (pairingAlertsEnabled()) {
          void readPairingRequests().then((requests) => {
            if (!stopping && !window?.isVisible() && pairingAlertsEnabled()) alertPairing(requests);
          });
          void exec(path.join(bundle, 'lanvory'), ['files', 'incoming'], { timeout: 3000, maxBuffer: 16384 })
            .then(({ stdout }) => JSON.parse(stdout), () => null)
            .then((offers) => {
              if (stopping || window?.isVisible() || !Array.isArray(offers) || !pairingAlertsEnabled()) return;
              const unseen = offers.filter((offer) => offer?.id && !notifiedOffers.has(offer.id));
              if (!unseen.length) return;
              for (const offer of unseen) notifiedOffers.add(offer.id);
              const notice = new Notification({
                title: unseen.length === 1 ? `File request: ${unseen[0].name}` : `${unseen.length} incoming file requests`,
                body: 'Open Lanvory to approve or decline.',
              });
              notice.once('click', () => {
                openWindow();
                window?.webContents.send('lanvory:navigate', 'Sharing');
              });
              notice.show();
            });
        }
      }, 8000);
    }
    void daemonStatus(true);
    await createWindow(!menuBar || !existsSync(profileFlag('start-minimized')));
    void offerDesktopUpdate();
  }).catch(failStartup);
  app.on('before-quit', (event) => {
    browserAccess.stop();
    screenSender.close();
    screenViewer.close();
    if (quitWait) {
      event.preventDefault();
      return;
    }
    if (stopping) return;
    stopping = true;
    updateCheckController.abort();
    clearTimeout(recoveryTimer);
    clearInterval(backgroundCheck);
    pairingNotification?.close();
    pairingNotification = undefined;
    window?.hide();
    menuBar?.destroy();
    menuBar = undefined;
    activeSend?.abort();
    activePair?.abort();
    if (daemon?.pid && daemon.exitCode == null && daemon.signalCode == null) {
      event.preventDefault();
      quitWait = stopOwnedDaemon(daemon).finally(() => {
        quitWait = undefined;
        app.quit();
      });
    }
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
