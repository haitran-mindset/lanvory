const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { BrowserWindow, ipcMain } = require('electron');

function createScreenViewer({ pullFrame, sendInput } = {}) {
  const page = path.join(__dirname, 'screen-viewer.html');
  const pageURL = pathToFileURL(page).href;
  let current;
  let latest;

  function close() {
    if (current && !current.window.isDestroyed()) current.window.close();
  }

  function reset() {
    latest = undefined;
    close();
  }

  function trustedViewer(event) {
    const contents = current?.window.webContents;
    return (
      contents &&
      event.sender === contents &&
      event.senderFrame === contents.mainFrame &&
      event.senderFrame?.url === pageURL
    );
  }

  ipcMain.handle('lanvory:viewer-fullscreen', (event, enabled) => {
    if (trustedViewer(event) && typeof enabled === 'boolean')
      current.window.setFullScreen(enabled);
  });
  ipcMain.handle('lanvory:viewer-close', (event) => {
    if (trustedViewer(event)) close();
  });
  ipcMain.handle('lanvory:viewer-input', async (event, input) => {
    if (!trustedViewer(event) || typeof sendInput !== 'function') return { ok: false };
    const entry = current;
    if (!entry || !entry.controlAllowed || !entry.target || !input || typeof input !== 'object') {
      return { ok: false, controlAllowed: Boolean(entry?.controlAllowed) };
    }
    const res = await sendInput(entry.target, entry.id, input).catch(() => null);
    if (res && typeof res.controlAllowed === 'boolean' && res.controlAllowed !== entry.controlAllowed) {
      entry.controlAllowed = res.controlAllowed;
      if (entry.ready && !entry.window.isDestroyed()) {
        entry.window.webContents.send('lanvory:viewer-control-state', entry.controlAllowed);
      }
    }
    return res ?? { ok: false };
  });

  function validTarget(target) {
    return (
      target &&
      typeof target === 'object' &&
      typeof target.adapter === 'string' &&
      typeof target.endpoint === 'string' &&
      typeof target.fingerprint === 'string' &&
      /^[a-f0-9]{64}$/i.test(target.fingerprint)
    );
  }

  function open(owner, id, target) {
    if (current?.id === id && !current.window.isDestroyed()) {
      if (validTarget(target)) current.target = target;
      current.window.focus();
      return;
    }
    close();
    const viewer = new BrowserWindow({
      width: 1100,
      height: 720,
      minWidth: 420,
      minHeight: 280,
      show: false,
      title: 'Lanvory · Screen Viewer',
      backgroundColor: '#101314',
      webPreferences: {
        preload: path.join(__dirname, '../preload/screen-viewer.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const contents = owner.webContents;
    const restore = contents.getBackgroundThrottling();
    const entry = {
      window: viewer,
      id,
      ready: false,
      target: validTarget(target) ? target : undefined,
      controlAllowed: latest?.id === id ? Boolean(latest.controlAllowed) : false,
      sequence: latest?.id === id ? (latest.sequence ?? 0) : 0,
      frame: latest?.id === id ? latest.frame : undefined,
      gop: latest?.id === id && latest.gop ? [...latest.gop] : undefined,
    };
    current = entry;
    contents.setBackgroundThrottling(false);
    const pump = async () => {
      if (typeof pullFrame !== 'function') return;
      while (current === entry && !viewer.isDestroyed()) {
        const reply = await pullFrame(id, entry.sequence).catch(() => null);
        if (current !== entry || viewer.isDestroyed()) break;
        if (reply) update(id, reply);
        if (reply?.state && reply.state !== 'accepted') break;
        if (!reply || !reply.frame) {
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
      }
    };
    viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    viewer.webContents.on('will-navigate', (event) => event.preventDefault());
    const notifyFullScreen = (active) => {
      if (entry.ready && !viewer.isDestroyed())
        viewer.webContents.send('lanvory:viewer-fullscreen-state', active);
    };
    viewer.on('enter-full-screen', () => notifyFullScreen(true));
    viewer.on('leave-full-screen', () => notifyFullScreen(false));
    viewer.once('closed', () => {
      if (current !== entry) return;
      current = undefined;
      if (entry.controlAllowed && entry.target && typeof sendInput === 'function') {
        void sendInput(entry.target, entry.id, { type: 'release_all' }).catch(() => {});
      }
      if (!contents.isDestroyed()) contents.setBackgroundThrottling(restore);
    });
    viewer
      .loadFile(page)
      .then(() => {
        if (viewer.isDestroyed() || current !== entry) return;
        entry.ready = true;
        viewer.webContents.send('lanvory:viewer-control-state', entry.controlAllowed);
        if (entry.gop?.length) {
          for (const gopFrame of entry.gop) {
            viewer.webContents.send('lanvory:viewer-frame', gopFrame);
          }
        } else if (entry.frame) {
          viewer.webContents.send('lanvory:viewer-frame', entry.frame);
        }
        viewer.show();
        void pump();
      })
      .catch(() => {
        if (!viewer.isDestroyed()) viewer.close();
      });
  }

  function update(id, reply) {
    const entry = current;
    if (reply?.state !== 'accepted') {
      if (reply?.state === 'stopped') {
        if (latest?.id === id) latest = undefined;
        if (entry?.id === id) close();
      }
      return;
    }
    const controlAllowed = reply.controlAllowed === true;
    if (latest?.id === id) latest.controlAllowed = controlAllowed;
    if (entry?.id === id && entry.controlAllowed !== controlAllowed) {
      entry.controlAllowed = controlAllowed;
      if (entry.ready && !entry.window.isDestroyed()) {
        entry.window.webContents.send('lanvory:viewer-control-state', controlAllowed);
      }
    }
    if (
      typeof reply.frame !== 'string' ||
      reply.frame.length > 4 * Math.ceil((640 * 1024) / 3)
    )
      return;
    let frame = reply.frame;
    let gop;
    if (reply.region) {
      if (
        typeof reply.baseFrame !== 'string' ||
        reply.baseFrame.length + reply.frame.length >
          4 * Math.ceil((640 * 1024) / 3) + 4
      )
        return;
      frame = {
        frame: reply.frame,
        baseFrame: reply.baseFrame,
        region: reply.region,
      };
    } else if (reply.frame.startsWith('TFZIM')) {
      const bytes = Uint8Array.from(Buffer.from(reply.frame, 'base64'));
      const baseBytes =
        typeof reply.baseFrame === 'string' && reply.baseFrame.startsWith('TFZIM')
          ? Uint8Array.from(Buffer.from(reply.baseFrame, 'base64'))
          : undefined;
      frame = baseBytes ? { bytes, baseBytes } : { bytes };
      const isKey = bytes.byteLength >= 5 && (bytes[4] & 0x01) !== 0;
      if (isKey) {
        gop = [frame];
      } else if (latest?.id === id && Array.isArray(latest.gop) && latest.gop.length < 240) {
        gop = [...latest.gop, { bytes }];
      } else if (baseBytes) {
        gop = [{ bytes: baseBytes }, { bytes }];
      }
    }
    const seq = typeof reply.sequence === 'number' ? reply.sequence : 0;
    latest = { id, frame, gop, sequence: seq, controlAllowed };
    if (!entry || entry.id !== id || entry.window.isDestroyed()) return;
    if (seq > entry.sequence) entry.sequence = seq;
    entry.frame = frame;
    entry.gop = gop;
    if (entry.ready)
      entry.window.webContents.send('lanvory:viewer-frame', entry.frame);
  }

  function isOpen(id) {
    return Boolean(
      id && current && current.id === id && !current.window.isDestroyed(),
    );
  }

  function sequence(id) {
    if (current?.id === id) return current.sequence;
    if (latest?.id === id) return latest.sequence ?? 0;
    return 0;
  }

  return { open, update, reset, isOpen, sequence };
}

module.exports = { createScreenViewer };
