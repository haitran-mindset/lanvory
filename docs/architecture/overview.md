# Architecture

Every device owns its identity, local settings and permissions. Electron main is the only desktop process permitted to call the daemon. The renderer receives a narrow, versioned API from preload. The CLI is a second local client.

```mermaid
flowchart LR
    R[Renderer] --> P[Preload]
    P --> M[Electron main]
    M --> D[Go daemon]
    C[CLI] --> D
    D --> K[Owner-only identity file]
    D --> S[Local SQLite]
    D --> L[Approved LAN interface]
    D --> N[BLE + Wi-Fi P2P helper]
    L --> B[Peer daemon]
    N -->|Direct Wi-Fi TCP bridge| B
    M -. Release metadata check .-> G[GitHub Releases]
```

The macOS daemon provides owner-authenticated IPC over a private Unix socket. Its Ed25519 identity seed is persisted locally under `~/.lanvory/identity.key` (`0600`) inside an owner-only (`0700`) directory, while SQLite holds profile metadata, adapter approvals, trusted peers, grants, sync state, and transfer history. DNS-SD advertises availability using a random label. Resolving a record checks the approved interface and subnet without granting trust.

## Peer paths and resource protocols

LAN discovery uses DNS-SD on approved interfaces. The macOS Nearby helper uses BLE to discover nearby devices and Network.framework's peer-to-peer Wi-Fi transport to bridge TCP between the two daemons. In both paths, names and discovery metadata are candidate hints until pairing verifies the peer.

| Capability | Protocol and boundary |
| --- | --- |
| Discovery | [LAN DNS-SD](../protocols/discovery.md) and [Bluetooth + Wi-Fi P2P](../protocols/nearby.md) provide distinct discovery paths. |
| Pairing | [Confirmed pairing](../protocols/pairing.md) uses TLS 1.3, an Ed25519 peer identity, and a session-derived confirmation code. Both devices approve. |
| Drop and Bridge | [Drop](../protocols/drop.md) verifies each approved file with SHA-256. [Bridge](../protocols/bridge.md) forwards only to locally registered loopback services. Over LAN, both prefer [QUIC](../protocols/quic.md) and fall back to pinned TCP after a handshake timeout. |
| Folder Sync | [Folder Sync](../protocols/sync.md) runs over scoped TCP with mutual TLS. It compares SHA-256 hashes and attempts to keep conflict copies during bidirectional writes. |
| Live Resource Mount | [Live Resource Mount](../protocols/mount.md) exposes individually granted WebDAV exports through a local loopback proxy using mutually authenticated TCP or QUIC. |
| Screen Sharing | [Screen Sharing](../protocols/screen-sharing.md) uses Lanvory's cross-platform media engine (`ScreenCaptureKit → VideoToolbox` H.264 `LVH1` on macOS, with Electron WebCodecs/JPEG/region fallback) relayed by Go Core (`Session · Buffer · Adaptive Bitrate`) over LAN/P2P-scoped mutual TLS, with per-session acceptance and in-memory viewing. |
| Release notices | The Electron main process checks GitHub for a newer stable release. The user's download action opens the matching DMG in the browser for manual installation. See [macOS packaging](../deployment/macos.md). |

See [local IPC](../protocols/ipc.md), [peer permissions](../security/permissions.md), and the [threat model](../security/threat-model.md) for the trust boundaries.

## Activity & Insights

Press **⌘0** or **Ctrl+0** while Lanvory is focused, or search **Go to Activity & Insights** in the Command Palette.

The daemon counts sent and received application-protocol bytes for File Transfer, Folder Sync, Live Resources, and Screen Sharing after peer TLS authentication. The totals include protocol messages and partially completed operations. They exclude TLS, QUIC and IP overhead, retransmissions, and traffic outside those features. Daily aggregates are stored locally for seven calendar days with feature and peer fingerprint. No traffic payloads are saved by the meter. The live rate uses daemon counters sampled every two seconds while the page is open.

Connection Quality measures an authenticated challenge/echo after the TLS handshake, on the selected LAN TCP route or active Wi-Fi P2P bridge. For older mutually paired peers that only support the verification protocol, Activity & Insights shows authenticated connection time, including TLS setup, as a separate metric. The echo sample includes TCP and peer processing time and does not estimate radio signal strength.

## Browser Access

See the [Browser Access guide](../protocols/browser-access.md) for the desktop and guest workflows.

The desktop can share one selected file, macOS window or display, or registered local HTTP service with browsers on the same approved LAN. The host creates an on-demand HTTP listener bound to the current LAN IPv4 address and checks the client subnet. Its random link key is carried in the URL fragment, and the guest page sends it back only in authorization headers or the download form. QR codes are generated locally. Sessions last ten minutes and close when ended, when the LAN listener becomes unavailable, or when the desktop closes.

File sessions stream the selected file from an open descriptor, report file size to the guest, and count completed downloads. A screen viewer receives a separate credential and must be approved individually. The host can revoke that credential or end the whole session. Browser screen sessions push JPEG or PNG frames over WebSocket (`/frame-ws`) with HTTP polling fallback, keep only the latest frame in memory, and expose neither audio nor input control. Browser Access uses unencrypted HTTP on the LAN and is intended for trusted local networks. The paired-device protocols continue to use their own authenticated transports.

For **Share service**, the host picks a registered loopback HTTP service by ID. Named guests first request approval, then receive a session-scoped browser credential. Requests are forwarded only to the selected loopback endpoint. Ending the session, withdrawing the service from the registry, or revoking a guest removes browser access. The gateway supports HTTP pages, API requests (including Next.js Server Actions/RSC and app auth/CSRF headers), Server-Sent Events (`text/event-stream`), and WebSocket upgrades, while blocking cross-origin redirects.

## Reference decisions

- [RFC 6762](https://datatracker.ietf.org/doc/rfc6762/) and [RFC 6763](https://datatracker.ietf.org/doc/html/rfc6763) define multicast discovery and service records. Treat records as untrusted and minimize metadata.
- [LocalSend](https://github.com/localsend/protocol/blob/main/README.md) demonstrates direct offline transfer. Lanvory will use its own wire format and approval model.
- [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) documents platform differences. Lanvory currently keeps identity ownership in the daemon and uses the owner-only state directory for key storage.

## Distributed dependency notices

Compared the macOS arm64 bundle in `dist/macos/0.1.0-arm64-smHPyR` against its installed dependencies and linked Go modules.

- React and React DOM 19.3.1 and Zod 4.6.7 declare MIT. Lucide React 0.468.0 declares ISC. The package also includes the Scheduler dependency notice.
- Electron 45.4.1 ships its own license and Chromium attribution HTML. Both match the installed Electron distribution.
- Go's runtime license and the license of every module identified by `go version -m` match the local sources. The linked modules are quic-go 0.65.0 (MIT), golang.org/x/crypto 0.54.0, golang.org/x/net 0.56.0, and golang.org/x/sys 0.47.0. The package includes the corresponding Go module patent notices where supplied.
- `otool -L` shows SQLite, Security and CoreFoundation are linked from macOS system paths. The package uses the system libraries.

This inventory covers the audited ad hoc macOS arm64 build. Re-run the checks when changing packaged dependencies and during release review. See [cross-platform architecture](cross-platform.md) for the credential-store, IPC, interface-binding, and packaging specifications for Linux and Windows platforms.
