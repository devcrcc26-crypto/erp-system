'use client';

import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  type LucideIcon,
} from 'lucide-react';
import { MetaItem } from '@/components/modules/hr/shared/hr-page-chrome';
import { accent } from '@/lib/theme/accent';
import { tokens } from '@/lib/theme/tokens';

/** Two-column label/value grid used by the employee detail pages. */
export const PROFILE_FIELD_GRID = 'grid grid-cols-1 gap-3 sm:grid-cols-2';

/** Shows `-` for null, undefined, or blank text. */
export function displayText(value: string | null | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : '-';
}

/**
 * Bordered section - same chrome as the HR employee detail sections.
 */
export function ProfileSection({
  title,
  extra,
  children,
  className = '',
  bodyClassName = '',
}: {
  title: string;
  extra?: React.ReactNode;
  children: React.ReactNode;
  /** Modifier on the section, e.g. `erp-employee-section--docs`. */
  className?: string;
  bodyClassName?: string;
}): React.ReactNode {
  return (
    <section className={`erp-employee-section ${className}`.trim()}>
      <div className="erp-employee-section-header">
        <h3 className="erp-employee-section-title">{title}</h3>
        {extra ? <div className="erp-employee-section-extra">{extra}</div> : null}
      </div>
      <div className={`erp-employee-section-body ${bodyClassName}`.trim()}>
        {children}
      </div>
    </section>
  );
}

/** One read-only label/value pair inside a `PROFILE_FIELD_GRID`. */
export function ProfileField({
  label,
  children,
  wide = false,
}: {
  label: string;
  children: React.ReactNode;
  wide?: boolean;
}): React.ReactNode {
  const item = <MetaItem label={label}>{children}</MetaItem>;
  return wide ? <div className="sm:col-span-2">{item}</div> : item;
}

/**
 * Empty state for a profile section or table: icon, message and an optional
 * hint. One look for every tab (also used as a table's `emptyText`).
 */
export function ProfileEmptyState({
  icon,
  message,
  description,
}: {
  icon: React.ReactNode;
  message: string;
  description?: string;
}): React.ReactNode {
  return (
    <div className="erp-profile-docs-empty">
      <div className="erp-profile-docs-empty-icon" aria-hidden>
        {icon}
      </div>
      <p className="erp-profile-docs-empty-title">{message}</p>
      {description ? (
        <p className="erp-profile-docs-empty-hint">{description}</p>
      ) : null}
    </div>
  );
}

/** Colour of a stat card's dot; the value itself always stays neutral. */
export type ProfileStatTone = 'accent' | 'neutral' | 'danger' | 'warning';

const STAT_DOT: Record<ProfileStatTone, string> = {
  accent: accent.primary,
  neutral: 'var(--erp-n-400)',
  danger: tokens.colorRed400,
  warning: tokens.colorAmber400,
};

/**
 * Summary card for a profile tab: label with a small coloured dot, a neutral
 * number, and an optional hint. Colour lives only on the dot.
 */
export function ProfileStatCard({
  label,
  value,
  hint,
  tone = 'accent',
  dotColor,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: ProfileStatTone;
  /** Category colour for the dot (e.g. overtime buckets); overrides tone. */
  dotColor?: string;
}): React.ReactNode {
  return (
    <article className="erp-leave-balance-card erp-profile-stat">
      <div className="erp-leave-balance-card-head">
        <span
          className="erp-leave-balance-dot"
          style={{ background: dotColor ?? STAT_DOT[tone] }}
          aria-hidden
        />
        <p className="erp-leave-balance-label">{label}</p>
      </div>
      <p className="erp-leave-balance-value">
        <span className="erp-leave-balance-remaining erp-profile-stat-value">
          {value}
        </span>
      </p>
      {hint ? <p className="erp-leave-balance-meta">{hint}</p> : null}
    </article>
  );
}

export type ProfileNoticeTone = 'info' | 'success' | 'warning' | 'error';

const NOTICE_ICON: Record<ProfileNoticeTone, LucideIcon> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: AlertCircle,
};

/**
 * Neutral notice for a profile tab. The box stays grey; only the small icon
 * carries the tone. Errors are announced (`role="alert"`).
 */
export function ProfileNotice({
  tone = 'info',
  title,
  description,
  action,
  className = '',
}: {
  tone?: ProfileNoticeTone;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}): React.ReactNode {
  const Icon = NOTICE_ICON[tone];
  return (
    <div
      className={`erp-profile-notice erp-profile-notice--${tone} ${className}`.trim()}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      <span className="erp-profile-notice-icon" aria-hidden>
        <Icon size={16} strokeWidth={2} />
      </span>
      <div className="erp-profile-notice-body">
        <p className="erp-profile-notice-title">{title}</p>
        {description ? (
          <div className="erp-profile-notice-description">{description}</div>
        ) : null}
        {action ? <div className="erp-profile-notice-action">{action}</div> : null}
      </div>
    </div>
  );
}
