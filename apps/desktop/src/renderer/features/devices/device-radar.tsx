import { useState } from 'react';
import { CheckCircle2, ChevronRight, Laptop, Loader2, Monitor, X } from 'lucide-react';

export type RadarDiscoveredPeer = {
  id: string;
  name: string;
  transport: string;
  paired?: boolean;
  pairing?: boolean;
  onPair?(): void;
  onCancelPair?(): void;
};

const ORBIT_ANGLES = [-48, 32, 138, 215, -132, 88];
const ORBIT_RADII = [122, 146, 126, 148, 122, 146];

export function DeviceRadar({
  deviceName,
  online,
  scanning,
  discovered,
  onDiscover,
}: {
  deviceName?: string;
  online: boolean;
  scanning?: boolean;
  discovered: RadarDiscoveredPeer[];
  onDiscover(): void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const visiblePeers = discovered.slice(0, 6);
  const selectedPeer =
    visiblePeers.find((item) => item.id === selectedId) ?? null;

  return (
    <div
      className="device-radar"
      data-online={online}
      data-scanning={Boolean(scanning)}
      aria-label="Local device radar"
    >
      <div className="device-radar-glow" aria-hidden="true" />
      <span className="device-radar-ring device-radar-ring-outer" aria-hidden="true" />
      <span className="device-radar-ring device-radar-ring-inner" aria-hidden="true" />
      <span className="device-radar-sweep" aria-hidden="true" />
      <span className="device-radar-pulse" aria-hidden="true" />
      <span className="device-radar-pulse device-radar-pulse-delayed" aria-hidden="true" />

      <button
        type="button"
        className="device-radar-center"
        onClick={onDiscover}
        disabled={!online}
        title="Scan nearby devices"
      >
        <span className="device-radar-avatar">
          <Monitor size={24} aria-hidden="true" />
        </span>
      </button>

      <div className="device-radar-you">
        <strong className="device-radar-you-name">
          {deviceName ?? 'This device'}
        </strong>
        <span className="device-radar-you-tag">You</span>
      </div>

      {visiblePeers.map((peer, index) => {
        const angle = (ORBIT_ANGLES[index % ORBIT_ANGLES.length] * Math.PI) / 180;
        const radius = ORBIT_RADII[index % ORBIT_RADII.length];
        const x = Math.round(Math.cos(angle) * radius);
        const y = Math.round(Math.sin(angle) * radius);
        const isSelected = selectedPeer?.id === peer.id;
        const align = x > 40 ? 'right' : x < -40 ? 'left' : 'center';
        const placement = y > 20 ? 'top' : 'bottom';
        return (
          <div
            key={peer.id}
            className="device-radar-node-slot"
            data-selected={isSelected}
            style={{ transform: `translate(${x}px, ${y}px)` }}
          >
            <button
              type="button"
              className="device-radar-node"
              data-selected={isSelected}
              data-paired={Boolean(peer.paired)}
              data-pairing={Boolean(peer.pairing)}
              style={{
                animationDelay: `${index * 90}ms, ${index * 450}ms`,
              }}
              onClick={() =>
                setSelectedId((prev) => (prev === peer.id ? null : peer.id))
              }
              title={
                peer.pairing
                  ? `${peer.name} (${peer.transport}) — Pairing…`
                  : `${peer.name} (${peer.transport})`
              }
            >
              <span className="device-radar-node-avatar">
                <Laptop size={17} aria-hidden="true" />
                {peer.pairing ? (
                  <span className="device-radar-node-badge device-radar-node-badge-pairing" aria-label="Pairing">
                    <Loader2 size={10} className="spin" aria-hidden="true" />
                  </span>
                ) : peer.paired ? (
                  <span className="device-radar-node-badge" aria-label="Paired">
                    <CheckCircle2 size={10} aria-hidden="true" />
                  </span>
                ) : null}
              </span>
              <span className="device-radar-node-label">{peer.name}</span>
            </button>

            {isSelected && (
              <div
                className="device-radar-popover"
                data-placement={placement}
                data-align={align}
                role="dialog"
                aria-label={`Actions for ${peer.name}`}
              >
                <div className="device-radar-popover-info">
                  <strong title={peer.name}>{peer.name}</strong>
                  <span>{peer.transport}</span>
                </div>
                <div className="device-radar-popover-actions">
                  {peer.pairing ? (
                    peer.onCancelPair ? (
                      <button
                        type="button"
                        className="device-radar-popover-cancel"
                        onClick={() => peer.onCancelPair?.()}
                      >
                        <Loader2 size={13} className="spin" aria-hidden="true" />
                        <span>Pairing · Cancel</span>
                      </button>
                    ) : (
                      <span className="device-radar-popover-cancel">
                        <Loader2 size={13} className="spin" aria-hidden="true" />
                        <span>Pairing</span>
                      </span>
                    )
                  ) : peer.paired ? (
                    <span className="device-radar-popover-paired">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      Paired
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="primary device-radar-popover-pair"
                      onClick={() => {
                        peer.onPair?.();
                      }}
                    >
                      <span>Pair</span>
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="device-radar-popover-close"
                    aria-label="Close device actions"
                    onClick={() => setSelectedId(null)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
