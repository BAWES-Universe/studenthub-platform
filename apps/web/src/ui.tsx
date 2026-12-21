import { type ReactNode as Node, useId, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { X, CheckCircle2, Info, CircleAlert, FolderSearch, ChevronRight, Link2 } from 'lucide-react'
import { useHub } from './hub'
import { Button } from './components/ui/button'
export { Button }
type Children = { children?: Node }
export function Page({
  title,
  sub,
  actions,
  eyebrow,
  children,
}: Children & { title: Node; sub?: Node; eyebrow?: Node; actions?: Node }) {
  return (
    <div className="page stack">
      <header className="page-heading between">
        <div>
          {eyebrow && <div className="kicker">{eyebrow}</div>}
          <h1>{title}</h1>
          {sub && <p>{sub}</p>}
        </div>
        {actions && <div className="line page-actions">{actions}</div>}
      </header>
      {children}
    </div>
  )
}
export function Panel({
  title,
  action,
  className = '',
  children,
}: Children & { title?: Node; action?: Node; className?: string }) {
  return (
    <section className={'panel ' + className}>
      {(title || action) && (
        <div className="between panel-heading">
          <h2>{title}</h2>
          {action}
        </div>
      )}
      {children}
    </section>
  )
}
export function Pill({
  tone = 'neutral',
  children,
}: Children & { tone?: 'blue' | 'good' | 'warn' | 'bad' | 'neutral' }) {
  return <span className={'pill ' + tone}>{children}</span>
}
export function Notice({
  tone = 'info',
  title,
  children,
}: Children & { tone?: 'good' | 'warn' | 'bad' | 'info'; title?: Node }) {
  const Icon = tone === 'info' ? Info : tone === 'good' ? CheckCircle2 : CircleAlert
  return (
    <div className={'notice ' + tone} role={tone === 'bad' ? 'alert' : 'status'}>
      <Icon size={17} />
      <div>
        {title && <strong>{title}</strong>}
        {children}
      </div>
    </div>
  )
}
export function Avatar({ name }: { name: string }) {
  return (
    <span className={'avatar paint-' + (name.charCodeAt(0) % 8 || 0)} aria-hidden="true">
      {name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((s) => s[0])
        .join(' ')}
    </span>
  )
}
const marks = [
  <g key="bayt">
    <path
      d="M9 26v-7a11 11 0 0 1 22 0v7m-17 0v-7a6 6 0 0 1 12 0v7m-6-7v7M9 31h22"
      fill="none"
      stroke="currentColor"
      strokeWidth="3.2"
    />
  </g>,
  <path key="marble" d="m7 27 6-18 7 12 7-12 6 18-7 4-3-9-3 8-4-8-2 9Z" />,
  <path key="relay" d="M7 16 22 7h11L18 16h12L14 32H7l10-12H7Z" />,
  <path key="leaf" d="M6 8q15 0 15 14Q17 31 6 8ZM33 9Q32 26 17 32q3-21 16-23Z" />,
  <g key="art">
    {[0, 45, 90, 135].map((a) => (
      <rect key={a} x="16" y="5" width="8" height="30" rx="4" transform={'rotate(' + a + ' 20 20)'} />
    ))}
  </g>,
  <path key="tide" d="M5 23q10-28 19-8t11-2Q28 43 17 24T5 23" />,
  <g key="ink">
    <path fillRule="evenodd" d="M20 5a15 15 0 1 1-15 15H20V5Zm1 17H10a10 10 0 1 0 11-11Z" />
  </g>,
  <path key="cube" d="m20 6 14 7-14 8-14-8Zm-14 11 12 7v10L6 27Zm16 7 12-7v10l-12 7Z" />,
]
export function Logo({ n }: { n: number }) {
  const i = Math.abs(n) % 8
  return (
    <svg className={'emblem paint-' + i} viewBox="0 0 40 40" aria-hidden="true" fill="currentColor">
      {marks[i]}
    </svg>
  )
}
export function Stat({ label, value, hint, icon }: { label: Node; value: Node; hint?: Node; icon?: Node }) {
  return (
    <div className="stat">
      <div className="between muted small">
        <span>{label}</span>
        {icon}
      </div>
      <div className="stat-value num">{value}</div>
      {hint && <div className="small muted">{hint}</div>}
    </div>
  )
}
export function Empty({ title, text, action }: { title: Node; text?: Node; action?: Node }) {
  return (
    <div className="empty tight">
      <FolderSearch size={28} />
      <h3>{title}</h3>
      {text && <p>{text}</p>}
      {action}
    </div>
  )
}
export function Field({ label, children }: Children & { label: Node }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  )
}
export function KV({ label, value }: { label: Node; value: Node }) {
  return (
    <div className="kv between">
      <span className="muted">{label}</span>
      <div>{value}</div>
    </div>
  )
}
export function Row({
  id,
  title,
  sub,
  start,
  end,
  onClick,
}: {
  id: string
  title: Node
  sub?: Node
  start?: Node
  end?: Node
  onClick?: () => void
}) {
  const { detail } = useHub()
  const body = (
    <>
      {start}
      <span className="row-text">
        <span className="strong">{title}</span>
        {sub && <span className="row-sub">{sub}</span>}
      </span>
      {end && <span className="row-end">{end}</span>}
      {onClick && <ChevronRight className="flip row-arrow" size={16} />}
    </>
  )
  return onClick ? (
    <button
      type="button"
      data-row={id}
      aria-current={detail === id ? true : undefined}
      className="record"
      onClick={onClick}
    >
      {body}
    </button>
  ) : (
    <div className="record">{body}</div>
  )
}
export function Tabs({
  items,
  value,
  onChange,
}: {
  items: ReadonlyArray<{ id: string; label: string; count?: number }>
  value: string
  onChange: (id: string) => void
}) {
  return (
    <div className="tabs">
      {items.map((x) => (
        <button
          key={x.id}
          aria-pressed={value === x.id}
          type="button"
          onClick={(e) => {
            onChange(x.id)
            e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          }}
        >
          {x.label}
          {x.count !== undefined && <span>{x.count}</span>}
        </button>
      ))}
    </div>
  )
}
export function Inspector({
  title,
  sub,
  actions,
  children,
}: Children & { title: Node; sub?: Node; actions?: Node }) {
  const { close, t, detail, notify } = useHub(),
    ref = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    ref.current?.focus({ preventScroll: true })
    ref.current?.scrollTo(0, 0)
  }, [detail])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(location.href)
      notify(t('Record link copied', 'تم نسخ رابط السجل'))
    } catch {
      notify(t('Copy the link from your browser', 'انسخ الرابط من المتصفح'))
    }
  }
  return createPortal(
    <aside className="inspector" aria-label={t('Record details', 'تفاصيل السجل')} ref={ref} tabIndex={-1}>
      <div className="inspect-head">
        <div>
          <h2>{title}</h2>
          {sub && <div className="muted small">{sub}</div>}
        </div>
        <Button
          size="icon"
          variant="quiet"
          onClick={copy}
          aria-label={t('Copy record link', 'نسخ رابط السجل')}
        >
          <Link2 />
        </Button>
        <Button
          size="icon"
          variant="secondary"
          onClick={close}
          aria-label={t('Close details', 'إغلاق التفاصيل')}
        >
          <X />
        </Button>
      </div>
      <div className="stack inspect-body">{children}</div>
      {actions && <div className="inspect-actions line">{actions}</div>}
    </aside>,
    document.getElementById('inspector')!,
  )
}
export function Modal({
  title,
  onClose,
  actions,
  children,
}: Children & { title: Node; onClose: () => void; actions?: Node }) {
  const id = useId(),
    { t } = useHub(),
    ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    const input = dialog.querySelector<HTMLElement>('[data-initial]')
    input?.focus()
    return () => dialog.close()
  }, [])
  return createPortal(
    <dialog
      ref={ref}
      className="sheet"
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose()
      }}
    >
      <div>
        <div className="between modal-head">
          <h2 id={id}>{title}</h2>
          <Button variant="quiet" size="icon" onClick={onClose} aria-label={t('Close', 'إغلاق')}>
            <X />
          </Button>
        </div>
        <div className="stack modal-body">{children}</div>
        {actions && <div className="line modal-foot">{actions}</div>}
      </div>
    </dialog>,
    document.body,
  )
}
