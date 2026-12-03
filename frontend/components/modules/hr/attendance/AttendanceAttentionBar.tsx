'use client';

import { useState } from 'react';
import { Button } from 'antd';
import { CloseOutlined, WarningOutlined } from '@ant-design/icons';
import { useEpcTranslation } from '@/hooks/use-epc-translation';

const KEY = 'pages.hr.attendance.review.attention';

export interface AttendanceAttentionItem {
  key: string;
  label: string;
  /** When set the item renders as a link (sets a filter or scrolls); otherwise plain text. */
  onSelect?: () => void;
}

export interface AttendanceAttentionBarProps {
  items: AttendanceAttentionItem[];
  /** Override the default "Needs attention" label (list vs review namespaces). */
  label?: string;
  /** Override the dismiss button aria-label. */
  dismissLabel?: string;
}

/**
 * One compact, dismissible bar with everything an attendance month still needs.
 * Items either jump to the filtered table or state a condition, instead of a
 * stack of coloured alert boxes.
 */
export default function AttendanceAttentionBar({
  items,
  label,
  dismissLabel,
}: AttendanceAttentionBarProps): React.ReactNode {
  const { t } = useEpcTranslation();
  // Dismissal lasts until the items change (new key) or the page reloads.
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const key = items.map((item) => item.label).join('|');
  if (items.length === 0 || dismissedKey === key) {
    return null;
  }

  return (
    <div className="erp-att-warnbar" role="status">
      <span className="erp-att-warnbar-icon" aria-hidden>
        <WarningOutlined />
      </span>
      <span className="erp-att-warnbar-label">
        {label ?? t(`${KEY}.label`)}
      </span>
      <ul className="erp-att-warnbar-items">
        {items.map((item) => (
          <li key={item.key}>
            {item.onSelect ? (
              <button
                type="button"
                className="erp-att-warnbar-link"
                onClick={item.onSelect}
              >
                {item.label}
              </button>
            ) : (
              <span className="erp-att-warnbar-text">{item.label}</span>
            )}
          </li>
        ))}
      </ul>
      <Button
        type="text"
        size="small"
        className="erp-att-warnbar-close"
        icon={<CloseOutlined />}
        aria-label={dismissLabel ?? t(`${KEY}.dismiss`)}
        onClick={() => setDismissedKey(key)}
      />
    </div>
  );
}
