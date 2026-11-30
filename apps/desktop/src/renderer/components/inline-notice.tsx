import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';

import './inline-notice.css';

const icons = {
  error: CircleAlert,
  warning: TriangleAlert,
  info: Info,
  success: CircleCheck,
};

export type InlineNoticeTone = keyof typeof icons;

export function InlineNotice({
  message,
  tone,
}: {
  message: string;
  tone: InlineNoticeTone;
}) {
  const Icon = icons[tone];
  return (
    <p
      className="inline-notice"
      data-tone={tone}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      <Icon size={17} aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}
