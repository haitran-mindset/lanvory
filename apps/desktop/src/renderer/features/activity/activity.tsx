import { Activity } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { InlineNotice } from '../../components/inline-notice';
import { SelectField } from '../../components/ui/select';
import { pairedDeviceName } from '../../services/paired-names';
import type { PeerRoute } from '../sharing/sharing';
import './activity.css';

const features = [
  { id: 'files', name: 'File Transfer', color: 'var(--accent)' },
  { id: 'sync', name: 'Folder Sync', color: 'var(--activity-download)' },
  { id: 'mount', name: 'Live Resources', color: 'var(--activity-mount)' },
  { id: 'screen', name: 'Screen Sharing', color: 'var(--activity-screen)' },
] as const;

const volume = z.object({
  incoming: z.number().nonnegative(),
  outgoing: z.number().nonnegative(),
});
const activitySchema = z.object({
  epoch: z.string(),
  total: volume,
  days: z.array(
    volume.extend({
      day: z.iso.date(),
      feature: z.enum(['files', 'sync', 'mount', 'screen']),
      peer: z.string(),
    }),
  ),
});

type Snapshot = z.infer<typeof activitySchema>;
type Sample = z.infer<typeof volume>;
const emptySample = (): Sample => ({ incoming: 0, outgoing: 0 });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const dayLabel = new Intl.DateTimeFormat(undefined, { weekday: 'short' });

function size(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i =
    bytes < 1
      ? 0
      : Math.min(
          Math.floor(Math.log(bytes) / Math.log(1024)),
          units.length - 1,
        );
  return `${number.format(bytes / 1024 ** i)} ${units[i]}`;
}

function Chart({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children: ReactNode;
}) {
  return (
    <section className="activity-chart">
      <h3>{title}</h3>
      <p>{detail}</p>
      {children}
    </section>
  );
}

const uploadColor = 'var(--accent)';
const downloadColor = 'var(--activity-download)';
const axis = { fill: 'var(--muted)', fontSize: 11 };
const tooltipStyle = {
  background: 'var(--panel)',
  border: '1px solid var(--line)',
  borderRadius: 8,
  color: 'var(--foreground)',
};
const tickBytes = (value: number) => size(value);
const fmtRate = (value: number) => `${size(value)}/s`;
const fmtRTT = (value: number) => `${number.format(value)} ms`;

function Lines({
  series,
  label,
  labels,
  unit,
}: {
  series: number[][];
  label: string;
  labels: string[];
  unit: (value: number) => string;
}) {
  if (series[0].length === 0)
    return <p className="activity-empty">Waiting for a sample.</p>;
  const points = series[0].map((value, index) => ({
    sample: index + 1,
    first: value,
    second: series[1]?.[index],
  }));
  return (
    <div className="activity-plot">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <LineChart
          data={points}
          margin={{ top: 10, right: 8, bottom: 0, left: 4 }}
          accessibilityLayer
          aria-label={label}
        >
          <CartesianGrid
            vertical={false}
            stroke="var(--line)"
            strokeDasharray="3 5"
          />
          <XAxis dataKey="sample" hide />
          <YAxis
            domain={[0, 'auto']}
            axisLine={false}
            tickLine={false}
            tick={axis}
            tickFormatter={unit}
            width={84}
          />
          <Tooltip
            contentStyle={tooltipStyle}
            labelFormatter={(value) => `Sample ${value}`}
            formatter={(value) =>
              typeof value === 'number' ? unit(value) : '—'
            }
          />
          <Line
            dataKey="first"
            name={labels[0]}
            stroke={uploadColor}
            strokeWidth={2}
            dot={points.length === 1}
            isAnimationActive={false}
          />
          {labels[1] && (
            <Line
              dataKey="second"
              name={labels[1]}
              stroke={downloadColor}
              strokeWidth={2}
              dot={points.length === 1}
              isAnimationActive={false}
            />
          )}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function ActivityInsights({
  active,
  routes,
  names,
}: {
  active: boolean;
  routes: Record<string, PeerRoute>;
  names: Record<string, string>;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'unavailable'>(
    'loading',
  );
  const [rates, setRates] = useState<Sample[]>([]);
  const [peer, setPeer] = useState('');
  const [autoTrack, setAutoTrack] = useState(false);
  const [latency, setLatency] = useState<number[]>([]);
  const [pinging, setPinging] = useState(false);
  const [pingError, setPingError] = useState<string>();
  const [handshake, setHandshake] = useState(false);
  const request = useRef(0);
  const [trusted, setTrusted] = useState<Set<string>>();
  const peers = Object.values(routes).filter((route) => trusted?.has(route.fingerprint));
  const selected = peers.find((route) => route.fingerprint === peer);
  const fingerprint = selected?.fingerprint;
  const adapter = selected?.adapter;
  const endpoint = selected?.endpoint;

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let last: Snapshot | undefined;
    let lastTime = 0;
    async function sample() {
      const [snapshotResponse, trustedResponse] = await Promise.all([
        window.lanvory.activitySnapshot().catch(() => null),
        window.lanvory.trustedPeers().catch(() => null),
      ]);
      if (disposed) return;
      const savedPeers = z.array(z.object({ fingerprint: z.string() })).safeParse(trustedResponse);
      if (savedPeers.success) {
        setTrusted(new Set(savedPeers.data.map(({ fingerprint }) => fingerprint)));
      }
      const result = activitySchema.safeParse(snapshotResponse);
      if (result.success) {
        const now = performance.now();
        if (last?.epoch === result.data.epoch) {
          const seconds = Math.max(1, now - lastTime) / 1000;
          const previous = last.total;
          const next = result.data.total;
          const sample = {
            incoming: Math.max(0, next.incoming - previous.incoming) / seconds,
            outgoing: Math.max(0, next.outgoing - previous.outgoing) / seconds,
          };
          setRates((values) => [...values.slice(-29), sample]);
        } else {
          setRates([]);
        }
        last = result.data;
        lastTime = now;
        setSnapshot(result.data);
        setStatus('ready');
      } else {
        last = undefined;
        setRates([]);
        setStatus('unavailable');
      }
      timer = setTimeout(sample, 2000);
    }
    void sample();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [active]);

  useEffect(() => {
    request.current++;
    setLatency([]);
    setPinging(false);
    setPingError(undefined);
    return () => {
      request.current++;
    };
  }, [fingerprint, adapter, endpoint]);

  useEffect(() => {
    if (!active || !adapter || !endpoint || !fingerprint) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    if (autoTrack) {
      async function poll() {
        const ok = await measure();
        if (disposed) return;
        if (!ok) {
          setAutoTrack(false);
          return;
        }
        timer = setTimeout(poll, 10000);
      }
      void poll();
    } else {
      // Take a short 5-sample burst once when opening a peer so the chart
      // renders a trend line immediately without continuous background polling.
      async function initialBurst() {
        for (let i = 0; i < 5 && !disposed; i++) {
          const ok = await measure();
          if (disposed || !ok || i === 4) break;
          await new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 500);
          });
        }
      }
      void initialBurst();
    }
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [active, autoTrack, adapter, endpoint, fingerprint]);

  async function measure(): Promise<boolean> {
    if (!adapter || !endpoint || !fingerprint || pinging)
      return true;
    const id = ++request.current;
    setPinging(true);
    setPingError(undefined);
    const result = await window.lanvory
      .activityLatency(adapter, endpoint, fingerprint)
      .catch(() => null);
    if (request.current !== id) return false;
    const ms = result?.latencyMs;
    if (
      result?.verified &&
      typeof ms === 'number' &&
      Number.isFinite(ms) &&
      ms >= 0
    ) {
      const includesHandshake = result.handshake === true;
      setLatency((values) =>
        handshake === includesHandshake ? [...values.slice(-29), ms] : [ms],
      );
      setHandshake(includesHandshake);
      setPinging(false);
      return true;
    } else {
      setPingError(result?.error ?? 'Could not measure latency. Restart Lanvory and try again.');
      setPinging(false);
      return false;
    }
  }

  const dayKey = (date: Date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date();
    date.setDate(date.getDate() - (6 - index));
    return { date, ...emptySample() };
  });
  const byDay = new Map(days.map((day) => [dayKey(day.date), day]));
  const devices = new Map<string, number>();
  const featureTotals = new Map<string, number>();
  for (const row of snapshot?.days ?? []) {
    const day = byDay.get(row.day);
    if (!day) continue;
    day.incoming += row.incoming;
    day.outgoing += row.outgoing;
    const bytes = row.incoming + row.outgoing;
    featureTotals.set(row.feature, (featureTotals.get(row.feature) ?? 0) + bytes);
    if (row.peer) devices.set(row.peer, (devices.get(row.peer) ?? 0) + bytes);
  }
  const featureData = features.map((feature) => ({
    ...feature,
    bytes: featureTotals.get(feature.id) ?? 0,
  }));
  const measuredFeatures = featureData.filter(({ bytes }) => bytes > 0);
  const sorted = [...devices.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const daily = days.map(({ date, ...sample }) => ({
    day: dayLabel.format(date),
    date: dayKey(date),
    ...sample,
  }));
  const deviceData = sorted.map(([id, bytes]) => ({
    id,
    name: pairedDeviceName(id, names),
    bytes,
  }));
  const maxDeviceBytes = Math.max(1, deviceData[0]?.bytes ?? 0);
  const current = rates.at(-1);

  return (
    <div className="activity-insights">
      <p className="activity-intro">
        Traffic and connection checks across your devices.
      </p>
      {(!active || status !== 'ready') && (
        <p role="status">
          {active && status === 'loading'
            ? 'Reading activity…'
            : 'Activity is temporarily unavailable.'}
        </p>
      )}
      <Chart
        title="Network Throughput"
        detail="Upload and download across measured features, sampled every 2 seconds."
      >
        <div className="activity-legend">
          <span>
            Upload{' '}
            <strong>{current ? `${size(current.outgoing)}/s` : '—'}</strong>
          </span>
          <span>
            Download{' '}
            <strong>{current ? `${size(current.incoming)}/s` : '—'}</strong>
          </span>
        </div>
        <Lines
          series={[rates.map((r) => r.outgoing), rates.map((r) => r.incoming)]}
          label="Upload and download rate over the most recent samples"
          labels={['Upload', 'Download']}
          unit={fmtRate}
        />
      </Chart>
      <Chart
        title="Data Transfer Activity"
        detail="Application traffic sent and received over the last seven days."
      >
        {snapshot ? (
          <div className="activity-plot">
            <ResponsiveContainer width="100%" height="100%" minWidth={0}>
              <BarChart
                data={daily}
                margin={{ top: 10, right: 8, bottom: 0, left: 4 }}
                accessibilityLayer
                aria-label="Daily sent and received bytes"
              >
                <CartesianGrid
                  vertical={false}
                  stroke="var(--line)"
                  strokeDasharray="3 5"
                />
                <XAxis
                  dataKey="day"
                  axisLine={false}
                  tickLine={false}
                  tick={axis}
                />
                <YAxis
                  allowDecimals={false}
                  axisLine={false}
                  tickLine={false}
                  tick={axis}
                  tickFormatter={tickBytes}
                  width={84}
                />
                <Tooltip
                  contentStyle={tooltipStyle}
                  labelFormatter={(_, payload) =>
                    payload[0]?.payload.date ?? ''
                  }
                  formatter={(value) =>
                    typeof value === 'number' ? size(value) : '—'
                  }
                />
                <Bar
                  dataKey="outgoing"
                  name="Sent"
                  fill={uploadColor}
                  radius={[4, 4, 0, 0]}
                  isAnimationActive={false}
                />
                <Bar
                  dataKey="incoming"
                  name="Received"
                  fill={downloadColor}
                  radius={[4, 4, 0, 0]}
                  isAnimationActive={false}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <p className="activity-empty">Waiting for traffic data.</p>
        )}
        <div className="activity-legend">
          <span>Sent</span>
          <span>Received</span>
        </div>
      </Chart>
      <Chart
        title="Traffic by Feature"
        detail="Total sent and received by feature over the last seven days."
      >
        <div className="activity-feature">
          {measuredFeatures.length > 0 && (
            <div className="activity-donut">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <PieChart
                  accessibilityLayer
                  aria-label="Data transferred by measured feature"
                >
                  <Pie
                    data={measuredFeatures}
                    dataKey="bytes"
                    nameKey="name"
                    innerRadius="68%"
                    outerRadius="92%"
                    stroke="none"
                    isAnimationActive={false}
                  >
                    {measuredFeatures.map(({ id, color }) => (
                      <Cell key={id} fill={color} />
                    ))}
                  </Pie>
                  <Tooltip
                    contentStyle={tooltipStyle}
                    formatter={(value) =>
                      typeof value === 'number' ? size(value) : '—'
                    }
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
          <ul className="activity-feature-totals">
            {featureData.map(({ id, name, color, bytes }) => (
              <li key={id}>
                <span className="activity-feature-dot" style={{ background: color }} />
                <span>{name}</span>
                <strong>{snapshot ? size(bytes) : '—'}</strong>
              </li>
            ))}
          </ul>
        </div>
      </Chart>
      <Chart
        title="Device Activity"
        detail="Devices ranked by total traffic over the last seven days."
      >
        {deviceData.length ? (
          <ol className="activity-devices">
            {deviceData.map((device) => (
              <li key={device.id}>
                <div className="activity-device-label">
                  <span>{device.name}</span>
                  <strong>{size(device.bytes)}</strong>
                </div>
                <div className="activity-device-track" aria-hidden="true">
                  <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                    <BarChart
                      data={[device]}
                      layout="vertical"
                      margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
                      accessibilityLayer={false}
                    >
                      <XAxis type="number" domain={[0, maxDeviceBytes]} hide />
                      <YAxis type="category" dataKey="name" hide />
                      <Bar
                        dataKey="bytes"
                        barSize={6}
                        fill={uploadColor}
                        radius={3}
                        isAnimationActive={false}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p className="activity-empty">
            No measured traffic with paired devices.
          </p>
        )}
      </Chart>
      <Chart
        title="Connection Quality"
        detail="Authenticated round-trip latency over LAN or Bluetooth + Wi-Fi P2P."
      >
        <div className="activity-controls">
          <SelectField
            label="Device"
            placeholder={
              peers.length ? 'Choose a paired device' : 'No connected devices'
            }
            value={selected ? peer : ''}
            onValueChange={setPeer}
            disabled={!peers.length}
            options={peers.map((route) => ({
              value: route.fingerprint,
              label: `${pairedDeviceName(route.fingerprint, names)} · ${route.adapter === 'p2p' ? 'Wi-Fi P2P' : 'LAN'}`,
            }))}
          />
          <button
            type="button"
            className="refresh"
            onClick={() => void measure()}
            disabled={!selected || pinging}
          >
            <Activity size={16} aria-hidden="true" />
            {pinging ? 'Measuring…' : 'Measure RTT'}
          </button>
          <button
            type="button"
            className={autoTrack ? 'primary' : 'refresh'}
            onClick={() => setAutoTrack((v) => !v)}
            disabled={!selected}
            aria-pressed={autoTrack}
          >
            {autoTrack ? 'Auto-track: On' : 'Auto-track: Off'}
          </button>
        </div>
        {pingError && (
          <InlineNotice
            tone="error"
            message={pingError}
          />
        )}
        {latency.length > 0 && (
          <p>
            {handshake ? 'Latest connection time' : 'Latest RTT'} <strong>{number.format(latency.at(-1)!)} ms</strong>
          </p>
        )}
        {handshake && latency.length > 0 && (
          <p>This device reports connection time, including the TLS handshake.</p>
        )}
        <Lines
          series={[latency]}
          label="Verified peer latency over the most recent measurements"
          labels={[handshake && latency.length ? 'Connection time' : 'RTT']}
          unit={fmtRTT}
        />
      </Chart>
    </div>
  );
}
