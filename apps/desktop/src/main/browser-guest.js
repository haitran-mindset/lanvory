(() => {
  const portal = location.pathname === '/_lanvory/' ? '/_lanvory' : '';
  const invitation = location.hash.slice(1);
  const saved = invitation ? null : history.state;
  const linkKey = invitation || saved?.linkKey || '';
  const viewerKey = saved?.viewerKey;
  history.replaceState({ linkKey, viewerKey }, '', portal + '/');
  const title = document.querySelector('#title');
  const status = document.querySelector('#status');
  const fileName = document.querySelector('#file-name');
  const download = document.querySelector('form[action="/download"]');
  const join = document.querySelector('#viewer-request');
  const viewerName = document.querySelector('#viewer-name');
  const screen = document.querySelector('#screen');
  const viewer = document.querySelector('#viewer');
  const resolution = document.querySelector('#resolution');
  const fullscreen = document.querySelector('#fullscreen');
  const sessionTimer = document.querySelector('#session-timer');
  fullscreen.hidden = !document.fullscreenEnabled;
  let timerHandle;

  function startGuestTimer(remainingMs) {
    if (!sessionTimer || typeof remainingMs !== 'number' || remainingMs <= 0)
      return;
    const expiresAt = Date.now() + remainingMs;
    const render = () => {
      const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      const h = Math.floor(left / 3600);
      const m = Math.floor((left % 3600) / 60);
      const s = left % 60;
      sessionTimer.textContent =
        h > 0
          ? `Expires in ${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
          : `Expires in ${m}:${String(s).padStart(2, '0')}`;
      sessionTimer.dataset.urgent = String(left <= 120);
      sessionTimer.hidden = false;
      if (left <= 0) clearInterval(timerHandle);
    };
    clearInterval(timerHandle);
    render();
    timerHandle = setInterval(render, 1000);
  }

  screen.addEventListener('load', () => {
    const label = `${screen.naturalWidth} × ${screen.naturalHeight}`;
    if (resolution.textContent !== label) resolution.textContent = label;
  });
  fullscreen.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement === viewer)
        await document.exitFullscreen();
      else await viewer.requestFullscreen();
    } catch {
      status.textContent = 'Full screen is unavailable in this browser.';
    }
  });
  document.addEventListener('fullscreenchange', () => {
    const active = document.fullscreenElement === viewer;
    fullscreen.setAttribute('aria-pressed', String(active));
    fullscreen.textContent = active ? 'Exit full screen' : 'Full screen';
  });
  let imageUrl;
  let etag;

  function clearScreen() {
    screen.hidden = true;
    viewer.hidden = true;
    resolution.textContent = '';
    if (document.fullscreenElement === viewer)
      void document.exitFullscreen().catch(() => {});
    screen.removeAttribute('src');
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
  }

  window.addEventListener('pagehide', clearScreen);

  function unavailable(
    message = 'This session is unavailable. Ask the sender for a new link.',
  ) {
    clearScreen();
    download.hidden = true;
    join.hidden = true;
    document.body.dataset.phase = 'ended';
    status.textContent = message;
  }

  async function request(route, key, options = {}) {
    return fetch(portal + route, {
      ...options,
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${key}`, ...options.headers },
    });
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0)
      return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index++;
    }
    return `${index === 0 ? value : value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[index]}`;
  }

  function scheduleFileExpiry(remainingMs) {
    setTimeout(async () => {
      try {
        const refreshed = await request('/session', linkKey);
        if (refreshed.ok) {
          const next = await refreshed.json();
          if (next.remainingMs > 500) {
            startGuestTimer(next.remainingMs);
            scheduleFileExpiry(next.remainingMs);
            return;
          }
        }
      } catch {}
      unavailable();
    }, Math.max(0, remainingMs));
  }

  async function openSession() {
    const response = await request('/session', linkKey);
    if (!response.ok) return unavailable();
    const session = await response.json();
    document.body.dataset.share = session.kind;
    startGuestTimer(session.remainingMs);
    if (session.kind === 'file') {
      title.textContent = 'File ready to download';
      status.textContent = '';
      const formattedSize = formatBytes(session.size);
      fileName.textContent = formattedSize
        ? `${session.name} · ${formattedSize}`
        : session.name;
      download.elements.namedItem('key').value = linkKey;
      download.hidden = false;
      scheduleFileExpiry(session.remainingMs);
    } else {
      title.textContent =
        session.kind === 'service' ? `Open ${session.name}` : 'Shared screen';
      if (viewerKey) await waitForApproval(viewerKey, true);
      else showJoin();
    }
  }

  function showJoin() {
    history.replaceState({ linkKey }, '', portal + '/');
    document.body.dataset.phase = 'invite';
    status.textContent = portal
      ? 'Ask the sender for permission to open this service.'
      : 'Ask the sender for permission to view their screen.';
    if (portal) document.querySelector('#join').textContent = 'Request access';
    join.hidden = false;
  }

  viewerName.addEventListener('input', () => viewerName.setCustomValidity(''));
  join.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = viewerName.value.trim();
    if (!name || /[\p{Cc}\p{Cf}]/u.test(name)) {
      viewerName.setCustomValidity('Enter a display name.');
      viewerName.reportValidity();
      return;
    }
    join.hidden = true;
    document.body.dataset.phase = 'pending';
    status.textContent = 'Sending request…';
    try {
      const response = await request('/join', linkKey, {
        method: 'POST',
        body: new URLSearchParams({ name }),
      });
      if (response.status === 400) {
        showJoin();
        viewerName.setCustomValidity('Enter a name up to 40 characters.');
        viewerName.reportValidity();
        return;
      }
      if (response.status === 429) {
        document.body.dataset.phase = 'invite';
        join.hidden = false;
        status.textContent =
          'The viewer list is full. Ask the sender to free a slot, then try again.';
        return;
      }
      if (!response.ok) return unavailable();
      const viewer = await response.json();
      history.replaceState(
        { linkKey, viewerKey: viewer.key },
        '',
        portal + '/',
      );
      status.textContent = `${viewer.name} · Waiting for approval…`;
      await waitForApproval(viewer.key);
    } catch {
      unavailable();
    }
  });

  async function waitForApproval(key, resume = false) {
    try {
      const response = await request('/viewer', key);
      if (!response.ok)
        return resume && response.status === 403 ? showJoin() : unavailable();
      const viewer = await response.json();
      if (viewer.state === 'denied') {
        return unavailable('The sender declined or ended your access.');
      }
      if (viewer.state === 'approved') {
        if (portal) {
          const opened = await request('/open', key, { method: 'POST' });
          if (!opened.ok) return unavailable();
          location.replace('/');
          return;
        }
        document.body.dataset.phase = 'live';
        status.textContent = 'Waiting for a screen frame…';
        return view(key);
      }
      document.body.dataset.phase = 'pending';
      const pending = `${viewer.name} · Waiting for approval…`;
      if (status.textContent !== pending) status.textContent = pending;
      setTimeout(() => void waitForApproval(key), 750);
    } catch {
      unavailable();
    }
  }

  function showBlobFrame(blob) {
    const next = URL.createObjectURL(blob);
    const previous = imageUrl;
    imageUrl = next;
    screen.src = next;
    screen.hidden = false;
    viewer.hidden = false;
    if (status.textContent !== 'Viewing live screen')
      status.textContent = 'Viewing live screen';
    if (previous) URL.revokeObjectURL(previous);
  }

  function view(key) {
    if (typeof WebSocket !== 'function') {
      void viewPolling(key);
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${proto}//${location.host}/frame-ws?key=${encodeURIComponent(key)}`,
    );
    ws.binaryType = 'blob';
    let fallenBack = false;
    const fallback = async () => {
      if (fallenBack) return;
      fallenBack = true;
      try {
        const res = await request('/viewer', key);
        if (!res.ok) return unavailable('The sender ended your access.');
        const info = await res.json();
        if (info.state === 'approved') void viewPolling(key);
        else unavailable('The sender ended your access.');
      } catch {
        unavailable();
      }
    };
    ws.onmessage = (event) => {
      if (event.data instanceof Blob) showBlobFrame(event.data);
    };
    ws.onerror = () => ws.close();
    ws.onclose = () => void fallback();
  }

  async function viewPolling(key) {
    try {
      const response = await request('/frame', key, {
        headers: etag ? { 'If-None-Match': etag } : {},
      });
      if (response.status === 200) {
        etag = response.headers.get('ETag');
        showBlobFrame(await response.blob());
      } else if (response.status === 403) {
        return unavailable('The sender ended your access.');
      } else if (response.status === 204) {
        etag = undefined;
        clearScreen();
        if (status.textContent !== 'Waiting for a screen frame…')
          status.textContent = 'Waiting for a screen frame…';
      } else if (response.status !== 304) {
        return unavailable();
      }
      const delay =
        response.status === 200 ? 48 : response.status === 304 ? 65 : 110;
      setTimeout(() => void viewPolling(key), document.hidden ? 500 : delay);
    } catch {
      unavailable();
    }
  }

  void openSession().catch(unavailable);
})();
