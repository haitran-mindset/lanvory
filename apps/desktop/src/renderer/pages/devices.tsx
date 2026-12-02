import { useState } from 'react';
import { Monitor, ShieldCheck, Wifi } from 'lucide-react';
import { DeviceRadar, type RadarDiscoveredPeer } from '../features/devices/device-radar';
import { MyDevice } from '../features/devices/my-device';
import { NearbyServices, type PairingTarget } from '../features/devices/nearby';
import { PairingPanel } from '../features/devices/pairing';
import { TrustedPeers } from '../features/devices/trusted-peers';
import type { PeerRoute } from '../features/sharing/sharing';
import { readPairedNames } from '../services/paired-names';
import type { IdentityResponse } from '../services/identity';

export function DevicesPage({ response, retrying, visible, incomingPairingEnabled, scanRevision, nearbyCount, counts, trustRevision, pairingTarget, routes,
  onDiscover, onServices, onNetwork, onRetry, onRename, onCount: setNearbyCount, onSelectPeer, onClearTarget, onResetTarget, onPaired, onRemoved, onTrustChange }: {
  response?: IdentityResponse;
  retrying: boolean;
  visible: boolean;
  incomingPairingEnabled: boolean;
  scanRevision: number;
  nearbyCount?: number;
  counts: { trusted?: number; services?: number; transfers?: number };
  trustRevision: number;
  pairingTarget: { revision: number; target?: PairingTarget };
  routes?: Record<string, PeerRoute>;
  onDiscover(): void;
  onServices(): void;
  onNetwork(): void;
  onRetry(): void;
  onRename(name: string): Promise<boolean>;
  onCount(count?: number): void;
  onSelectPeer(target: PairingTarget): void;
  onClearTarget(): void;
  onResetTarget(): void;
  onPaired(peer: PeerRoute): void;
  onRemoved?(fingerprint: string): void;
  onTrustChange(): void;
}) {
  const identity = response?.device;
  const [filter, setFilter] = useState<'all' | 'nearby' | 'trusted'>('all');

  const [pairingScanRevision, setPairingScanRevision] = useState(0);
  const [recentPairing, setRecentPairing] = useState<{ owner: string; route: PeerRoute }>();
  const [radarPeers, setRadarPeers] = useState<RadarDiscoveredPeer[]>([]);
  const pairedNames = identity ? readPairedNames(identity.id) : {};

  function handlePaired(peer: PeerRoute) {
    onPaired(peer);
    if (identity) setRecentPairing({ owner: identity.id, route: { ...peer } });
    onTrustChange();
  }

  function openManualPairing() {
    onClearTarget();
    document.getElementById('pairing-heading')?.focus();
  }

  return (
    <div className="dashboard devices-dashboard">
      <div className="devices-workspace-grid">
        <div className="devices-left-column">
          <section className="devices-hero-stage" aria-labelledby="hero">
            <div className="devices-hero-stage-content">
              <h1 id="hero">Your devices, connected <em>locally.</em></h1>
              <p className="devices-hero-sub">Find, share and sync between your devices on the same local network — no cloud, no limits.</p>
            </div>
            <DeviceRadar
              deviceName={identity?.name}
              online={Boolean(identity)}
              scanning={scanRevision > 0}
              discovered={radarPeers}
              onDiscover={onDiscover}
            />
          </section>

          <MyDevice incomingPairingEnabled={incomingPairingEnabled} response={response} retrying={retrying} onRetry={onRetry} onRename={onRename} />

          <div className="dashboard-metrics devices-left-metrics" aria-label="Devices overview">
            {([
              { icon: Monitor, count: nearbyCount, label: 'Nearby devices', sub: 'Discovered in scan', action: () => { setFilter('all'); onDiscover(); }, ariaLabel: 'View and scan nearby devices' },
              { icon: ShieldCheck, count: counts.trusted, label: 'Trusted devices', sub: 'Paired & verified', action: () => {
                setFilter('all');
                const el = document.getElementById('trusted-heading');
                el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                el?.focus({ preventScroll: true });
              }, ariaLabel: 'View paired devices' },
            ] as const).map(({ icon: Icon, count, label, sub, action, ariaLabel }) => (
              <button
                type="button"
                className="metric devices-metric-card"
                key={label}
                onClick={action}
                aria-label={ariaLabel}
              >
                <span className="devices-metric-icon"><Icon size={19} aria-hidden="true" /></span>
                <span className="devices-metric-copy">
                  <span className="devices-metric-label">{label}</span>
                  <small>{sub}</small>
                </span>
                <strong className="devices-metric-value">{count ?? '—'}</strong>
              </button>
            ))}
          </div>
        </div>

        <section className="devices device-directory" aria-labelledby="devices" hidden={filter === 'trusted'}>
          <h2 id="devices" className="sr-only">Devices</h2>
          <NearbyServices key={identity?.id} scanRevision={scanRevision} routes={routes} onCount={setNearbyCount} onDiscoveredChange={setRadarPeers} onNetwork={onNetwork}
            ready={Boolean(identity)} trustRevision={trustRevision} onVerified={onPaired} onConnected={handlePaired} onScanComplete={() => setPairingScanRevision((value) => value + 1)} onPair={onSelectPeer} onManualPair={openManualPairing} />
        </section>
      </div>

      <div className="devices-highlights-strip" aria-label="Local connection highlights">
        <div className="devices-highlight-item">
          <span className="devices-highlight-icon"><Wifi size={18} aria-hidden="true" /></span>
          <div>
            <strong>Same Wi-Fi or LAN</strong>
            <small>Both devices must be on the same local network subnet.</small>
          </div>
        </div>
        <div className="devices-highlight-item">
          <span className="devices-highlight-icon"><Monitor size={18} aria-hidden="true" /></span>
          <div>
            <strong>Keep Lanvory open</strong>
            <small>Ensure Lanvory is active on your other device to be found.</small>
          </div>
        </div>
        <div className="devices-highlight-item">
          <span className="devices-highlight-icon"><ShieldCheck size={18} aria-hidden="true" /></span>
          <div>
            <strong>Direct &amp; Private</strong>
            <small>100% peer-to-peer. Zero cloud servers or accounts needed.</small>
          </div>
        </div>
      </div>

      {identity && (
        <div className="device-register">
          <PairingPanel scanRevision={scanRevision + pairingScanRevision} onNetwork={onNetwork} selection={pairingTarget} onClearTarget={onClearTarget} onResetTarget={onResetTarget} visible={visible} onPaired={handlePaired} onChange={onTrustChange} />
          <TrustedPeers key={identity.id} ownerId={identity.id} externalRevision={trustRevision} visible={visible} routes={routes} scanRevision={pairingScanRevision} recentPairing={recentPairing && recentPairing.owner === identity.id ? recentPairing.route : undefined} onRemoved={(fingerprint) => {
            setRecentPairing((current) => (current?.route.fingerprint === fingerprint ? undefined : current));
            onRemoved?.(fingerprint);
          }} />
        </div>
      )}
    </div>
  );
}
