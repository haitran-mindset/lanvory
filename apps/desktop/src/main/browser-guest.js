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
  const screenCanvas = document.querySelector('#screen-canvas');
  const screenVideo = document.querySelector('#screen-video');
  const screenCtx = screenCanvas?.getContext('2d', { alpha: false });
  const viewer = document.querySelector('#viewer');
  const resolution = document.querySelector('#resolution');
  const streamModeBadge = document.querySelector('#stream-mode');
  const streamCodec = document.querySelector('#stream-codec');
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
  let h264Decoder;
  let h264Configured = false;
  let h264Size = '';
  let lastResolution = '';
  let lastCodecLabel = '';
  let lastMode = '';
  const streamModeLabels = {
    auto: 'Auto',
    text: 'Code & Text',
    motion: 'Motion & Video',
  };
  const h264Queue = [];
  let h264Draining = false;
  let rtcPeer;
  let rtcPendingIce = [];
  let rtcTimer;

  function setModeBadge(mode) {
    if (!streamModeBadge || !mode || lastMode === mode) return;
    const label = streamModeLabels[mode];
    if (!label) return;
    lastMode = mode;
    streamModeBadge.dataset.mode = mode;
    streamModeBadge.textContent = label;
  }

  function setCodecBadge(codec, label) {
    if (!streamCodec || lastCodecLabel === label) return;
    lastCodecLabel = label;
    streamCodec.dataset.codec = codec;
    streamCodec.textContent = label;
  }

  function updateVideoResolution() {
    if (!screenVideo || !screenVideo.videoWidth || !screenVideo.videoHeight)
      return;
    const label = `${screenVideo.videoWidth} × ${screenVideo.videoHeight}`;
    if (lastResolution !== label) {
      lastResolution = label;
      resolution.textContent = label;
    }
  }

  screenVideo?.addEventListener('loadedmetadata', updateVideoResolution);
  screenVideo?.addEventListener('resize', updateVideoResolution);

  function parseLVH1(bytes) {
    if (
      bytes.byteLength <= 11 ||
      bytes[0] !== 0x4c ||
      bytes[1] !== 0x56 ||
      bytes[2] !== 0x48 ||
      bytes[3] !== 0x31
    ) {
      return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const keyframe = (bytes[4] & 0x01) !== 0;
    const width = view.getUint16(5, false);
    const height = view.getUint16(7, false);
    const descLen = view.getUint16(9, false);
    if (width === 0 || height === 0 || 11 + descLen >= bytes.byteLength)
      return null;
    const description =
      descLen > 0 ? bytes.subarray(11, 11 + descLen) : undefined;
    const data = bytes.subarray(11 + descLen);
    return { keyframe, width, height, description, data };
  }

  async function probeH264Decoder(description) {
    if (typeof VideoDecoder !== 'function') return null;
    for (const codec of ['avc1.42002a', 'avc1.42001f']) {
      for (const hw of ['prefer-hardware', 'no-preference']) {
        const cfg = {
          codec,
          optimizeForLatency: true,
          hardwareAcceleration: hw,
          ...(description && description.length > 0 ? { description } : {}),
        };
        const support = await VideoDecoder.isConfigSupported(cfg).catch(
          () => null,
        );
        if (support?.supported) return cfg;
      }
    }
    return null;
  }

  async function decodeH264Packet(bytes) {
    const parsed = parseLVH1(bytes);
    if (!parsed || !screenCanvas || !screenCtx) return;
    const sizeKey = `${parsed.width}x${parsed.height}`;
    if (
      !h264Decoder ||
      h264Decoder.state === 'closed' ||
      h264Size !== sizeKey
    ) {
      h264Decoder?.close();
      h264Configured = false;
      h264Size = sizeKey;
      h264Decoder = new VideoDecoder({
        output: (decodedFrame) => {
          try {
            if (screenCanvas.width !== decodedFrame.displayWidth)
              screenCanvas.width = decodedFrame.displayWidth;
            if (screenCanvas.height !== decodedFrame.displayHeight)
              screenCanvas.height = decodedFrame.displayHeight;
            screenCtx.drawImage(decodedFrame, 0, 0);
            screen.hidden = true;
            screenCanvas.hidden = false;
            viewer.hidden = false;
            if (status.textContent !== 'Viewing live screen')
              status.textContent = 'Viewing live screen';
            setCodecBadge('h264', 'H.264 · WebCodecs');
            const label = `${decodedFrame.displayWidth} × ${decodedFrame.displayHeight}`;
            if (lastResolution !== label) {
              lastResolution = label;
              resolution.textContent = label;
            }
          } finally {
            decodedFrame.close();
          }
        },
        error: () => {
          h264Configured = false;
        },
      });
    }
    if (!h264Configured) {
      if (!parsed.keyframe) return;
      const cfg = await probeH264Decoder(parsed.description);
      if (!cfg) return;
      h264Decoder.configure(cfg);
      h264Configured = true;
    }
    h264Decoder.decode(
      new EncodedVideoChunk({
        type: parsed.keyframe ? 'key' : 'delta',
        timestamp: Math.round(performance.now() * 1000),
        data: parsed.data,
      }),
    );
  }

  async function drainH264Queue() {
    if (h264Draining) return;
    h264Draining = true;
    try {
      while (h264Queue.length > 0) {
        const bytes = h264Queue.shift();
        await decodeH264Packet(bytes).catch(() => {});
      }
    } finally {
      h264Draining = false;
    }
  }

  function clearScreen() {
    screen.hidden = true;
    if (screenCanvas) screenCanvas.hidden = true;
    if (screenVideo) {
      screenVideo.hidden = true;
      screenVideo.srcObject = null;
    }
    clearTimeout(rtcTimer);
    rtcPeer?.close();
    rtcPeer = undefined;
    rtcPendingIce = [];
    viewer.hidden = true;
    resolution.textContent = '';
    lastResolution = '';
    lastCodecLabel = '';
    if (streamCodec) {
      streamCodec.textContent = '';
      delete streamCodec.dataset.codec;
    }
    h264Queue.length = 0;
    h264Decoder?.close();
    h264Decoder = undefined;
    h264Configured = false;
    h264Size = '';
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
        if (viewer.streamMode) setModeBadge(viewer.streamMode);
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

  let pendingBlob;
  let pendingCodecLabel = 'JPEG';
  let renderingBlob = false;

  async function flushBlobFrames() {
    if (renderingBlob) return;
    renderingBlob = true;
    try {
      while (pendingBlob) {
        const blob = pendingBlob;
        const codecLabel = pendingCodecLabel;
        pendingBlob = undefined;
        const next = URL.createObjectURL(blob);
        const previous = imageUrl;
        screen.src = next;
        if (typeof screen.decode === 'function') {
          await screen.decode().catch(() => {});
        }
        imageUrl = next;
        screen.hidden = false;
        viewer.hidden = false;
        setCodecBadge('jpeg', codecLabel);
        if (status.textContent !== 'Viewing live screen')
          status.textContent = 'Viewing live screen';
        if (previous) URL.revokeObjectURL(previous);
      }
    } finally {
      renderingBlob = false;
    }
  }

  function showBlobFrame(blob, codecLabel = 'JPEG') {
    pendingBlob = blob;
    pendingCodecLabel = codecLabel;
    void flushBlobFrames();
  }

  async function view(key) {
    if (typeof WebSocket !== 'function') {
      void viewPolling(key);
      return;
    }
    const webrtcSupported =
      typeof RTCPeerConnection === 'function' && Boolean(screenVideo);
    const h264Supported = Boolean(await probeH264Decoder());
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const initialCodec = webrtcSupported
      ? 'webrtc'
      : h264Supported
        ? 'h264'
        : 'jpeg';
    const ws = new WebSocket(
      `${proto}//${location.host}/frame-ws?key=${encodeURIComponent(key)}&codec=${initialCodec}`,
    );
    ws.binaryType = 'arraybuffer';
    let activeCodec = initialCodec;
    let rtcReady = false;
    let fallenBack = false;

    const triggerWebRtcFallback = () => {
      if (activeCodec !== 'webrtc') return;
      clearTimeout(rtcTimer);
      rtcPeer?.close();
      rtcPeer = undefined;
      rtcPendingIce = [];
      activeCodec = h264Supported ? 'h264' : 'jpeg';
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'fallback', codec: activeCodec }));
      }
    };

    if (webrtcSupported) {
      rtcTimer = setTimeout(() => {
        if (!rtcReady) triggerWebRtcFallback();
      }, 3500);
    }

    const handleRtcMessage = async (msg) => {
      if (activeCodec !== 'webrtc' || !screenVideo) return;
      if (msg.type === 'offer' && msg.sdp) {
        rtcPeer?.close();
        rtcPendingIce = [];
        const pc = new RTCPeerConnection({ iceServers: [] });
        rtcPeer = pc;
        pc.ontrack = (event) => {
          if (rtcPeer !== pc) return;
          const stream = event.streams?.[0] ?? new MediaStream([event.track]);
          screenVideo.srcObject = stream;
          const cleanupListeners = () => {
            screenVideo.removeEventListener('loadedmetadata', markLive);
            screenVideo.removeEventListener('loadeddata', markLive);
            screenVideo.removeEventListener('playing', markLive);
            screenVideo.removeEventListener('resize', markLive);
          };
          const markLive = () => {
            if (rtcPeer !== pc || activeCodec !== 'webrtc') {
              cleanupListeners();
              return;
            }
            if (!screenVideo.videoWidth || !screenVideo.videoHeight) return;
            cleanupListeners();
            rtcReady = true;
            clearTimeout(rtcTimer);
            screen.hidden = true;
            if (screenCanvas) screenCanvas.hidden = true;
            screenVideo.hidden = false;
            viewer.hidden = false;
            setCodecBadge('webrtc', 'WebRTC · Live');
            if (status.textContent !== 'Viewing live screen')
              status.textContent = 'Viewing live screen';
            updateVideoResolution();
          };
          screenVideo.addEventListener('loadedmetadata', markLive);
          screenVideo.addEventListener('loadeddata', markLive);
          screenVideo.addEventListener('playing', markLive);
          screenVideo.addEventListener('resize', markLive);
          void screenVideo.play().then(markLive).catch(() => {});
        };
        pc.onicecandidate = (event) => {
          if (event.candidate && ws.readyState === 1) {
            ws.send(
              JSON.stringify({
                type: 'ice',
                candidate:
                  typeof event.candidate.toJSON === 'function'
                    ? event.candidate.toJSON()
                    : event.candidate,
              }),
            );
          }
        };
        pc.oniceconnectionstatechange = () => {
          if (
            pc.iceConnectionState === 'failed' ||
            pc.iceConnectionState === 'disconnected'
          ) {
            if (!rtcReady) triggerWebRtcFallback();
          }
        };
        await pc.setRemoteDescription(msg.sdp);
        for (const cand of rtcPendingIce) {
          await pc.addIceCandidate(cand).catch(() => {});
        }
        rtcPendingIce = [];
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (ws.readyState === 1) {
          ws.send(
            JSON.stringify({
              type: 'answer',
              sdp: {
                type: pc.localDescription.type,
                sdp: pc.localDescription.sdp,
              },
            }),
          );
        }
      } else if (msg.type === 'ice' && msg.candidate && rtcPeer) {
        if (rtcPeer.remoteDescription) {
          await rtcPeer.addIceCandidate(msg.candidate).catch(() => {});
        } else {
          rtcPendingIce.push(msg.candidate);
        }
      }
    };

    const fallback = async () => {
      if (fallenBack) return;
      fallenBack = true;
      clearTimeout(rtcTimer);
      rtcPeer?.close();
      rtcPeer = undefined;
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
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);
          if (msg && typeof msg === 'object') {
            if (msg.type === 'mode') {
              setModeBadge(msg.mode);
              return;
            }
            void handleRtcMessage(msg).catch(() => triggerWebRtcFallback());
          }
        } catch {}
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        if (activeCodec === 'webrtc' && rtcReady) return;
        const bytes = new Uint8Array(event.data);
        if (
          h264Supported &&
          bytes.byteLength > 11 &&
          bytes[0] === 0x4c &&
          bytes[1] === 0x56 &&
          bytes[2] === 0x48 &&
          bytes[3] === 0x31
        ) {
          if (h264Queue.length > 60) h264Queue.length = 0;
          h264Queue.push(bytes);
          void drainH264Queue();
          return;
        }
        showBlobFrame(new Blob([bytes]));
      } else if (event.data instanceof Blob) {
        if (activeCodec === 'webrtc' && rtcReady) return;
        showBlobFrame(event.data);
      }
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
        showBlobFrame(await response.blob(), 'JPEG · Polling');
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
