import { useEffect, useId, useState } from 'react';
import { AppWindow, Monitor, RefreshCw } from 'lucide-react';
import type { ScreenSource } from '../../../shared/desktop-api';
import './screen-sharing.css';

function SourceThumbnail({ source }: { source: ScreenSource }) {
  const [url, setUrl] = useState<string>();
  const thumbnail = source.thumbnail;

  useEffect(() => {
    if (!thumbnail) {
      setUrl(undefined);
      return;
    }
    const preview = URL.createObjectURL(
      new Blob([Uint8Array.from(thumbnail)], { type: 'image/png' }),
    );
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [thumbnail]);

  const Icon = source.kind === 'display' ? Monitor : AppWindow;
  return (
    <span className="screen-source-thumbnail" aria-hidden="true">
      {url ? (
        <img src={url} alt="" loading="lazy" decoding="async" />
      ) : (
        <Icon size={28} />
      )}
    </span>
  );
}

export function ScreenSourcePicker({
  sources,
  selection,
  disabled,
  refreshing,
  onSelect,
  onRefresh,
}: {
  sources: ScreenSource[];
  selection: string;
  disabled: boolean;
  refreshing: boolean;
  onSelect(id: string): void;
  onRefresh(): void;
}) {
  const headingId = useId();
  return (
    <div className="screen-source-browser" aria-busy={refreshing}>
      <div className="screen-source-toolbar">
        <h3 id={headingId}>Choose what to share</h3>
        <button
          type="button"
          className="screen-source-refresh"
          disabled={disabled}
          onClick={onRefresh}
        >
          <RefreshCw size={15} aria-hidden="true" />
          {refreshing ? 'Refreshing…' : 'Refresh sources'}
        </button>
      </div>
      <fieldset
        className="screen-source-picker"
        aria-labelledby={headingId}
        disabled={disabled}
      >
        {(
          [
            { kind: 'display', title: 'Displays' },
            { kind: 'window', title: 'Windows' },
          ] as const
        ).map(({ kind, title }) => {
          const group = sources.filter((source) => source.kind === kind);
          if (group.length === 0) return null;
          return (
            <div key={kind} className="screen-source-group">
              <h4>{title}</h4>
              <div className="screen-source-grid">
                {group.map((source) => (
                  <label className="screen-source-tile" key={source.id}>
                    <input
                      type="radio"
                      name={headingId}
                      value={source.id}
                      checked={selection === source.id}
                      onChange={() => onSelect(source.id)}
                    />
                    <SourceThumbnail source={source} />
                    <span className="screen-source-name" title={source.name}>
                      {source.name}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          );
        })}
      </fieldset>
    </div>
  );
}
