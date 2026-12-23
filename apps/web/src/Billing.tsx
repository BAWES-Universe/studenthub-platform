import { useState } from 'react'
import { ArrowUpRight, FilePlus2, Search } from 'lucide-react'
import { today, type T, type Work } from './model'
import { useHub } from './hub'
import { Button, Empty, Inspector, Logo, Page, Panel, Pill, Row, Tabs } from './ui'
import { Invoice, dateText, payLabel } from './Invoice'
import { canReadInvoice, invoiceId, invoiceInfo, invoiceLabel } from './billingLedger'
import './billing.css'
export type { BillingExtra } from './billingLedger'

interface Line {
  job: Work
  v: ReturnType<typeof invoiceInfo>
}

const ageOf = ({ v }: Line) =>
  !v.issued || !v.due ? '' : v.age === 0 ? 'current' : v.age > 30 ? 'older' : 'late'

function Aging({ lines, filter, pick }: { lines: Line[]; filter: string; pick: (key: string) => void }) {
  const { t, money, ar, role } = useHub()
  const groups = [
    { id: 'current', title: t('Not yet due', 'لم يحِن موعدها') },
    { id: 'late', title: t('1 – 30 days late', 'متأخرة ١–٣٠ يومًا') },
    { id: 'older', title: t('Over 30 days', 'متأخرة أكثر من ٣٠ يومًا') },
  ].map((group) => {
    const entries = lines.filter((line) => ageOf(line) === group.id)
    return { ...group, value: entries.reduce((sum, { v }) => sum + v.due, 0), count: entries.length }
  })
  const total = groups.reduce((sum, group) => sum + group.value, 0)
  return (
    <section className="bill-aging">
      <div className="bill-summary">
        <div className="small muted">
          {role === 'owner' ? t('To pay', 'المبلغ المستحق') : t('Outstanding balance', 'الرصيد المستحق')}
        </div>
        <bdi className="bill-amount">{money(total)}</bdi>
        <div className="bill-ribbon">
          <svg viewBox="0 0 1000 16" preserveAspectRatio="none" aria-hidden="true">
            {total > 0 &&
              groups.map((g, index) => (
                <rect
                  key={g.id}
                  className={'bill-' + g.id}
                  fill="currentColor"
                  x={(1000 * groups.slice(0, index).reduce((sum, group) => sum + group.value, 0)) / total}
                  y={0}
                  width={(1000 * g.value) / total}
                  height={16}
                />
              ))}
          </svg>
        </div>
        <span className="small muted">
          {t('As of ', 'حتى ')}
          <bdi>{dateText(today, ar)}</bdi>
        </span>
      </div>
      <div className="bill-age-keys">
        {groups.map((group) => (
          <button
            key={group.id}
            type="button"
            className="bill-age"
            aria-pressed={filter === group.id}
            onClick={() => pick(filter === group.id ? 'all' : group.id)}
          >
            <span className={'bill-dot bill-' + group.id} />
            <span>
              {group.title} <bdi className="muted">{group.count}</bdi>
            </span>
            <strong>
              <bdi>{money(group.value)}</bdi>
            </strong>
          </button>
        ))}
      </div>
    </section>
  )
}

function comparison(line: Line) {
  const paid = line.job.pay === 'paid' || line.job.pay === 'reconciled'
  if (!line.v.issued) return ''
  if (paid && line.v.due > 0) return 'client'
  if (!paid && line.v.due === 0 && line.job.received > 0) return 'worker'
  return ''
}

function labelOf({ job, v }: Line, t: T, owner: boolean) {
  if (v.hold) return t('Disputed', 'قيد الاعتراض')
  if (v.report) return owner ? t('Reported', 'أُبلغ عن التحويل') : t('Check receipt', 'تحقّق من الدفعة')
  if (v.receipt) return owner ? t('Matching', 'قيد المطابقة') : t('Match payment', 'طابق الدفعة')
  if (v.confirmed) return t('Confirmed', 'مؤكَّد')
  if (v.issued && v.due > 0 && !v.ack && owner && job.invoice === 'issued')
    return t('New invoice', 'فاتورة جديدة')
  return invoiceLabel(job, t)
}

function priority({ job, v }: Line) {
  if (v.report || v.receipt) return 0
  if (v.hold) return 1
  if (v.age) return 2
  if (job.invoice === 'none') return 3
  if (!v.issued) return 4
  return v.settled ? 6 : 5
}

export default function Billing() {
  const { data, role, screen } = useHub()
  return <Book key={[role, screen, data.org, data.branch].join('/')} />
}

function Book() {
  const { t, ar, data, role, screen, detail, open, close, money } = useHub()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const owner = role === 'owner'
  const receipts = screen === 'receipts'
  const disputes = screen === 'disputes'
  const all = data.jobs
    .filter((job) => canReadInvoice(data, job, role))
    .map((job) => ({ job, v: invoiceInfo(data, job) }))
  // Keep queue positions stable while the operator posts receipts and decisions.
  const [order] = useState(
    () =>
      new Map(
        [...all]
          .sort(
            (a, b) =>
              Number(b.job.id === data.active) - Number(a.job.id === data.active) ||
              priority(a) - priority(b) ||
              b.v.age - a.v.age,
          )
          .map(({ job }, index) => [job.id, index]),
      ),
  )
  all.sort((a, b) => (order.get(a.job.id) ?? -1) - (order.get(b.job.id) ?? -1))
  const source = all.filter(({ job, v }) =>
    disputes
      ? v.hold || v.events.some((e) => ['credit', 'resolve'].includes(e.kind))
      : receipts
        ? !!v.issued && !v.hold && (v.due > 0 || job.received > 0)
        : true,
  )
  const current = all.find(({ job }) => job.id === detail)
  const ready = all.find(({ job }) => job.invoice === 'none')
  const title = disputes
    ? t('Invoice disputes', 'اعتراضات الفواتير')
    : receipts
      ? t('Payment matching', 'مطابقة الدفعات')
      : owner
        ? t('Store invoices', 'فواتير الفرع')
        : t('Billing', 'الفوترة')
  const sub = disputes
    ? t(
        'Review disputed charges and trace every credit to the original invoice.',
        'راجع البنود المعترض عليها وتتبّع كل إشعار دائن إلى فاتورته الأصلية.',
      )
    : receipts
      ? t(
          'Check reported transfers against receipts, then reconcile the statement.',
          'تحقّق من وصول التحويلات المُبلّغ عنها ثم طابقها مع كشف الحساب.',
        )
      : owner
        ? t(
            'Confirm delivery, report transfers and check your statement.',
            'أكّد استلام الفواتير وأبلغ عن التحويلات وراجع كشف حسابك.',
          )
        : t(
            'From verified timesheets to reconciled client invoices.',
            'من كشوف الدوام المدقّقة إلى مطابقة فواتير العملاء.',
          )
  type Group = { id: string; label: string; contains: (line: Line) => boolean }
  const groups: Group[] = [{ id: 'all', label: t('All', 'الكل'), contains: () => true }]
  if (disputes) {
    groups.push(
      { id: 'open', label: t('For review', 'للمراجعة'), contains: ({ v }) => v.hold },
      { id: 'closed', label: t('Resolved', 'محسومة'), contains: ({ v }) => !v.hold },
    )
  } else {
    if (!receipts && !owner)
      groups.push(
        { id: 'ready', label: t('To bill', 'للفوترة'), contains: ({ job }) => job.invoice === 'none' },
        {
          id: 'draft',
          label: t('Drafts', 'المسوّدات'),
          contains: ({ job }) => job.invoice === 'draft' || job.invoice === 'reviewed',
        },
      )
    if (receipts)
      groups.push(
        { id: 'check', label: t('Reported', 'بلاغات التحويل'), contains: ({ v }) => !!v.report },
        { id: 'match', label: t('To match', 'للمطابقة'), contains: ({ v }) => !!v.receipt },
      )
    groups.push(
      { id: 'unpaid', label: t('Outstanding', 'مستحقة'), contains: ({ v }) => !!v.issued && v.due > 0 },
      { id: 'settled', label: t('Settled', 'مسدّدة'), contains: ({ v }) => v.settled },
    )
    if (owner) groups.push({ id: 'hold', label: t('Disputed', 'قيد الاعتراض'), contains: ({ v }) => v.hold })
  }
  const items = groups.map((g) => ({ id: g.id, label: g.label, count: source.filter(g.contains).length }))
  const contrasts = [
    { id: 'client', label: t('Worker paid · client balance open', 'صُرف الأجر · رصيد العميل مستحق') },
    { id: 'worker', label: t('Client paid · worker pay unconfirmed', 'سدّد العميل · صرف الأجر غير مؤكّد') },
  ]
  const comparisonActive = contrasts.some((c) => c.id === filter)
  const needle = query.trim().toLocaleLowerCase()
  const selected = groups.find((g) => g.id === filter)
  const rows = source.filter((line) => {
    if (
      selected
        ? !selected.contains(line)
        : comparisonActive
          ? comparison(line) !== filter
          : ageOf(line) !== filter
    )
      return false
    const { job, v } = line
    return (
      !needle ||
      [
        job.id,
        job.company,
        job.companyAr,
        job.title,
        job.titleAr,
        job.location,
        job.locationAr,
        v.issued && invoiceId(job.id),
        ...v.events.map((e) => e.reference),
      ]
        .join(' ')
        .toLocaleLowerCase()
        .includes(needle)
    )
  })
  const urgent = disputes
    ? rows.find(({ v }) => v.hold)
    : receipts
      ? rows.find(({ v }) => v.receipt || v.report)
      : undefined
  return (
    <Page
      title={title}
      sub={sub}
      actions={
        urgent ? (
          <Button onClick={() => open(urgent.job.id)}>
            {t('Review next', 'مراجعة التالي')} <ArrowUpRight size={17} />
          </Button>
        ) : screen === 'billing' && ready ? (
          <Button onClick={() => open(ready.job.id)}>
            <FilePlus2 size={17} />
            {t('New invoice', 'فاتورة جديدة')}
          </Button>
        ) : undefined
      }
    >
      {!disputes && !receipts && <Aging lines={all} filter={filter} pick={setFilter} />}
      <Panel className="bill-ledger">
        {screen === 'billing' && (
          <div className="bill-compare">
            {contrasts.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={c.id === filter}
                onClick={() => setFilter(filter === c.id ? 'all' : c.id)}
              >
                <bdi>{source.filter((line) => comparison(line) === c.id).length}</bdi>
                <span>{c.label}</span>
                <ArrowUpRight size={15} />
              </button>
            ))}
          </div>
        )}
        <div className="bill-search">
          <Tabs
            items={items}
            value={selected?.id ?? (comparisonActive ? '' : 'unpaid')}
            onChange={setFilter}
          />
          <label>
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t('Search billing records', 'البحث في سجلات الفوترة')}
              placeholder={t('Invoice or reference', 'رقم الفاتورة أو المرجع')}
            />
          </label>
        </div>
        <div className="list">
          {rows.map((line) => {
            const { job, v } = line
            const tone =
              v.hold || v.age > 0 ? 'warn' : v.report || v.receipt ? 'blue' : v.settled ? 'good' : 'neutral'
            const name = owner ? (ar ? job.titleAr : job.title) : ar ? job.companyAr : job.company
            return (
              <Row
                key={job.id}
                id={job.id}
                onClick={() => open(job.id)}
                start={<Logo n={job.org} />}
                title={
                  <>
                    <bdi>{name}</bdi> <bdi className="bill-ref">{v.issued ? invoiceId(job.id) : job.id}</bdi>
                  </>
                }
                sub={
                  <span className="bill-sub">
                    {!owner && <bdi>{ar ? job.locationAr : job.location}</bdi>}
                    {v.age > 0 ? (
                      <span className="bill-overdue">
                        {t(v.age + ' days overdue', 'متأخرة منذ ' + v.age + ' يومًا')}
                      </span>
                    ) : v.issued && v.due > 0 ? (
                      <span>
                        {t('Due ', 'تستحق في ')}
                        <bdi>{dateText(v.dueDate, ar)}</bdi>
                      </span>
                    ) : (
                      <bdi>{dateText(v.issued || job.date, ar)}</bdi>
                    )}
                  </span>
                }
                end={
                  <span className="bill-row-end">
                    {!owner && (
                      <span className="bill-pay">
                        <span>{t('Worker pay', 'أجر الموظف')}</span>
                        {payLabel(job.pay, t)}
                      </span>
                    )}
                    <span className="bill-money">
                      <small>
                        {!v.issued
                          ? t('Billable', 'قيمة الخدمة')
                          : v.due
                            ? t('Balance', 'الرصيد')
                            : t('Received', 'المستلم')}
                      </small>
                      <strong>
                        <bdi>{money(!v.issued ? v.gross : v.due || job.received)}</bdi>
                      </strong>
                    </span>
                    <Pill tone={tone}>{labelOf(line, t, owner)}</Pill>
                  </span>
                }
              />
            )
          })}
        </div>
        {rows.length === 0 && (
          <Empty
            title={t('No matching records', 'لا توجد سجلات مطابقة')}
            text={
              source.length
                ? t('Try a different status or reference.', 'جرّب حالة أو مرجعًا آخر.')
                : owner
                  ? t(
                      'Issued invoices for this store will appear here.',
                      'ستظهر هنا الفواتير الصادرة لهذا الفرع.',
                    )
                  : t('Nothing needs attention in this queue.', 'لا توجد عناصر للمراجعة هنا.')
            }
            action={
              source.length ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setFilter('all')
                    setQuery('')
                  }}
                >
                  {t('Clear filters', 'مسح عوامل التصفية')}
                </Button>
              ) : undefined
            }
          />
        )}
      </Panel>
      {current ? (
        <Invoice key={current.job.id} job={current.job} />
      ) : detail ? (
        <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
          <Empty
            title={t(
              'This invoice is unavailable in this workspace.',
              'لا تتوفر هذه الفاتورة في مساحة العمل الحالية.',
            )}
            action={
              <Button variant="secondary" onClick={close}>
                {t('Go back', 'رجوع')}
              </Button>
            }
          />
        </Inspector>
      ) : null}
    </Page>
  )
}
