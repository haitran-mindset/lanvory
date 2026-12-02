# Browser Access

Browser Access gives guests on the same local network temporary access to a file, a shared screen, or a registered HTTP service. Guests use a browser without installing Lanvory or pairing a device.

## Open Browser Access

Press **⌘8** on macOS or **Ctrl+8** while Lanvory is focused. You can also select **Browser Access** in the sidebar or search **Go to Browser Access** in the Command Palette.

Turn on **Local Network** on an approved adapter. The guest must be able to reach the host on that LAN. After starting a session, use **Copy link** or ask the guest to scan the QR code.

## Send a file

1. Select **Send a file**, then **Choose file & create link**.
2. Share the link or QR code with the recipient.
3. On the guest device, open the link, see the file name and size, and select **Download file**. The host can see completed downloads.

Anyone on the reachable LAN with the file link can download the selected file until the session ends.

## Share a screen

1. Select **Share screen** and choose **Find windows and displays**. Grant macOS Screen Recording access if prompted.
2. Choose a source, select a **Stream mode**, and start the screen session.
3. The guest enters a display name and selects **Request to watch**. Approve the request from the host's viewer list.
4. Once approved, the guest browser connects over a same-origin WebSocket (`/frame-ws`) and automatically negotiates the lowest-latency video path available on the local network:
   - **WebRTC · Live** (primary): Establishes an offline peer-to-peer `RTCPeerConnection` (`iceServers: []`, host ICE candidates only) signaled over `/frame-ws`, streaming the captured `MediaStream` directly at up to 60 fps with `contentHint` and `degradationPreference` tuned to the selected **Stream mode** (`Auto`, `Code & Text`, or `Motion & Video`).
   - **H.264 · WebCodecs** / **JPEG** (automatic fallback): If WebRTC cannot connect within 3.5 seconds (for example due to UDP/client-isolation restrictions) or is unavailable, the viewer seamlessly falls back on the same WebSocket to WebCodecs H.264 (`LVH1`) or zero-queue JPEG (`socket.writableLength === 0`), or HTTP `/frame` polling (`JPEG · Polling`).
   - While a screen session is active, Lanvory disables Chromium `backgroundThrottling` on the host window so frame delivery stays smooth when switching to another app. The guest viewer displays the active resolution and transport badge (`WebRTC · Live`, `H.264 · WebCodecs`, `JPEG`, or `JPEG · Polling`), prevents mobile input auto-zoom, and places the **Full screen** toolbar in its own header row above the video so it never obscures the shared screen. Browser viewing provides video only, without audio or remote input.

## Share a service

1. Start the HTTP app on the host. For an app at `http://127.0.0.1:3000`, open **Services → Share from this device**. Enter a service name such as `my-app`, the address `127.0.0.1`, and port `3000`, then select **Share service**.
2. In **Browser Access → Share service**, choose the registered service and select **Create service link**.
3. The guest opens the link, enters a display name, and selects **Request access**. After you approve, the browser opens the service.

Browser Access forwards HTTP requests, Server-Sent Events (`text/event-stream`), and WebSocket upgrades (`101 Switching Protocols`) to the selected loopback HTTP endpoint, while rewriting `Origin` to match the local service and blocking cross-origin HTTP redirects. Pairing and service permissions continue to apply to access through the desktop [Service Bridge](bridge.md).

## End a session

Choose a link lifetime from **5 minutes** to **2 hours** (default **10 minutes**) before starting. Both the host and the guest browser display a live countdown timer, and the host can click **+10 min** while a session is active (up to 2 hours remaining) without changing the link or QR code. Select **Revoke** to remove an individual screen or service guest, or **End session** to close access for everyone. Browser Access uses unencrypted HTTP on the LAN, so share links only on a network you trust.
