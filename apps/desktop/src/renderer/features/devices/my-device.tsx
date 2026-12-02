import { InlineNotice } from '../../components/inline-notice';
import { useRef, useState } from 'react';
import { Copy, Monitor, Pencil, X } from 'lucide-react';
import { daemonNotice, type IdentityResponse } from '../../services/identity';

export function MyDevice({ response, retrying, onRetry, incomingPairingEnabled, onRename }: {
  response?: IdentityResponse;
  retrying: boolean;
  incomingPairingEnabled: boolean;
  onRetry(): void;
  onRename?(name: string): Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const renameDialog = useRef<HTMLDialogElement>(null);
  const [nameInput, setNameInput] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState('');
  const [copyMessage, setCopyMessage] = useState<{
    message: string;
    copied: boolean;
  }>();
  const device = response?.device;
  const unavailable = response && !device && !response.startupPending && !response.startupSlow;

  async function copy(details = false) {
    if (!device) return;
    const copied = await (
      details
        ? window.lanvory.copyPairingDetails(device.fingerprint)
        : window.lanvory.copyFingerprint(device.fingerprint)
    ).catch(() => false);
    setCopyMessage({
      copied,
      message: details
        ? copied
          ? 'Pairing details copied.'
          : 'Turn on LAN and allow incoming pairing to copy pairing details.'
        : copied
          ? 'Device ID copied.'
          : 'Unable to copy the device ID.',
    });
  }

  return (
    <>
      <div className="my-device-card">
        <span className="panel-icon">
          <Monitor size={21} aria-hidden="true" />
        </span>
        <div className="my-device-card-label">
          <small>My device</small>
          <strong>
            {device?.name ??
              (unavailable ? 'Connection unavailable' : 'Connecting…')}
          </strong>
        </div>
        {device && onRename && (
          <button
            type="button"
            className="refresh my-device-rename-btn"
            aria-label="Rename this device"
            title="Rename this device"
            onClick={() => {
              setNameInput(device.name);
              setRenameError('');
              renameDialog.current?.showModal();
            }}
          >
            <Pencil size={15} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="refresh"
          aria-haspopup="dialog"
          aria-controls="identity-details"
          onClick={() => {
            setCopyMessage(undefined);
            dialog.current?.showModal();
          }}
        >
          {device ? 'View device ID' : 'View status'}
        </button>
        {unavailable && (
          <button type="button" className="primary" disabled={retrying} onClick={onRetry}>
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        )}
      </div>
      <dialog ref={renameDialog} className="pairing-dialog my-device-dialog" aria-labelledby="quick-rename-title">
        <div className="pairing-card-heading">
          <h3 id="quick-rename-title">Rename this device</h3>
          <button type="button" className="pairing-dismiss" aria-label="Close Rename this device" onClick={() => renameDialog.current?.close()}>
            <X size={20} aria-hidden="true" />
          </button>
        </div>
        <p>Other devices scanning nearby will see this name before pairing. Already paired devices keep the local name they saved for you.</p>
        <form
          className="trust-form"
          onSubmit={async (event) => {
            event.preventDefault();
            const trimmed = nameInput.trim();
            if (!trimmed || !onRename) return;
            setRenaming(true);
            setRenameError('');
            const ok = await onRename(trimmed).catch(() => false);
            setRenaming(false);
            if (ok) renameDialog.current?.close();
            else setRenameError('Could not update the device name.');
          }}
        >
          <label>
            Device name
            <input
              name="deviceName"
              maxLength={64}
              required
              autoFocus
              value={nameInput}
              onChange={(event) => setNameInput(event.target.value)}
            />
          </label>
          {renameError && <InlineNotice tone="error" message={renameError} />}
          <div className="pairing-actions">
            <button type="button" className="refresh" onClick={() => renameDialog.current?.close()}>Cancel</button>
            <button type="submit" className="primary" disabled={renaming || !nameInput.trim()}>
              {renaming ? 'Saving…' : 'Save name'}
            </button>
          </div>
        </form>
      </dialog>
      <dialog ref={dialog} id="identity-details" className="pairing-dialog my-device-dialog" aria-labelledby="my-device-title">
        <div className="pairing-card-heading">
          <h3 id="my-device-title">My device</h3>
          <button type="button" className="pairing-dismiss" aria-label="Close My device" onClick={() => dialog.current?.close()}>
            <X size={20} aria-hidden="true" />
          </button>
        </div>
        {device ? (
          <>
            <div className="my-device-name"><span className="panel-icon"><Monitor size={20} aria-hidden="true" /></span>
              <div><strong>{device.name}</strong><small>{device.os === 'darwin' ? 'macOS' : device.os}</small></div>
            </div>
            <h4>Device ID</h4>
            <code className="pairing-code">
              {device.fingerprint.slice(0, 8)}…{device.fingerprint.slice(-6)}
            </code>
            <p>
              Copy the full Device ID and share it through a trusted channel
              when someone wants to pair with this device.
            </p>
            <div className="pairing-actions">
              <button
                type="button"
                className="primary"
                onClick={() => void copy()}
              >
                <Copy size={16} aria-hidden="true" /> Copy device ID
              </button>
              {incomingPairingEnabled && (
                <button
                  type="button"
                  className="refresh"
                  onClick={() => void copy(true)}
                >
                  Copy pairing details
                </button>
              )}
              {copyMessage && (
                <InlineNotice
                  message={copyMessage.message}
                  tone={copyMessage.copied ? 'success' : 'error'}
                />
              )}
            </div>
          </>
        ) : (
          <>
            <InlineNotice
              message={daemonNotice(response)}
              tone={unavailable ? 'error' : 'info'}
            />
            <button
              type="button"
              className="refresh"
              disabled={retrying}
              onClick={onRetry}
            >
              Retry
            </button>
          </>
        )}
      </dialog>
    </>
  );
}
