import { useState } from 'react'
import { ArrowUpRight, FileUp, Landmark, Plus, Search, ShieldCheck } from 'lucide-react'
import { useHub } from './hub'
import { Avatar, Button, Empty, Modal, Page, Panel, Pill, Row } from './ui'
import { today, type Work } from './model'
import { PayTransfer, PayStatus } from './PayTransfer'
import { SalaryInput } from './SalaryInput'
import { booked, needsInput, readRecord, totalPay, verified } from './payroll-engine'
import { contractFor } from './loop'
import './payroll.css'

export type { PayrollExtra } from './payroll-engine'

export default function Payroll() {
  const { role, screen } = useHub()
  if (role !== 'payroll' && role !== 'approver') return null
  return <PayQueue key={role + screen} />
}

function PayQueue() {
  const { t, data, open, ar, detail, close, money, screen, role } = useHub()
  const [query, setQuery] = useState('')
  const [month, setMonth] = useState('')
  const [bucket, setBucket] = useState(-1)
  const [importing, setImporting] = useState(false)
  const [creating, setCreating] = useState(false)
  const [fresh, setFresh] = useState<Work>()
  const isInputs = screen === 'inputs'
  const isLedger = screen === 'ledger'
  const reviewer = role === 'approver'
  const records = data.payrollExtra?.records
  const assigned = data.jobs.filter(verified)
  const selected = assigned.find((w) => w.id === detail)
  const periods = Array.from(new Set(assigned.map((w) => w.date.slice(0, 7))))
    .sort()
    .reverse()
  const periodName = (value: string) =>
    new Intl.DateTimeFormat(ar ? 'ar-KW-u-nu-latn' : 'en-GB', {
      year: 'numeric',
      month: 'long',
      timeZone: 'Asia/Kuwait',
    }).format(new Date(value + '-01T00:00:00Z'))

  const scope = assigned.filter((w) => !month || w.date.startsWith(month))
  const wantsReversal = (w: Work) => Boolean(records?.[w.id]?.reversal)
  // The four buckets partition their screen. A click always explains the displayed total.
  function group(w: Work) {
    if (isLedger) {
      if (wantsReversal(w)) return 2
      if (w.pay === 'reversed') return 3
      return w.pay === 'paid' ? 0 : w.pay === 'reconciled' ? 1 : -1
    }
    if (isInputs) {
      if (wantsReversal(w)) return 3
      if (w.pay === 'prepared') return 1
      if (!needsInput(w)) return -1
      if (!w.bankReady || w.pay === 'failed' || w.pay === 'reversed' || w.late) return 2
      return 0
    }
    if (wantsReversal(w)) return 3
    if (w.pay === 'prepared') return 0
    if (w.pay === 'approved' || w.pay === 'ready') return 1
    if (w.pay === 'dispatched') return 2
    return w.pay === 'failed' ? 3 : -1
  }
  const names = isLedger
    ? [
        t('To reconcile', 'للمطابقة'),
        t('Reconciled', 'تمت المطابقة'),
        t('Reversal review', 'مراجعة العكس'),
        t('Reversed', 'قيود معكوسة'),
      ]
    : isInputs
      ? [
          t('To prepare', 'للإعداد'),
          t('To approve', 'للاعتماد'),
          t('Needs attention', 'تحتاج متابعة'),
          t('Reversal review', 'مراجعة العكس'),
        ]
      : [
          t('To approve', 'للاعتماد'),
          t('Bank preparation', 'تجهيز الملف'),
          t('Dispatched', 'أُرسلت'),
          t('Exceptions', 'استثناءات'),
        ]
  const rows = scope.filter((w) => group(w) !== -1)
  const groups = names.map((_name, n) => rows.filter((w) => group(w) === n))
  const amount = (list: Work[]) => list.reduce((sum, w) => sum + totalPay(w), 0)
  const normal = (s: string) => s.toLowerCase().trim()
  const search = normal(query)
  const visible = (groups[bucket] ?? rows).filter((w) =>
    normal(
      [w.worker, w.workerAr, w.company, w.companyAr, w.id, readRecord(data, w, t).run].join(' '),
    ).includes(search),
  )

  function priority(w: Work) {
    if (w.id === data.active) return -3
    if (reviewer && (w.pay === 'prepared' || wantsReversal(w))) return -2
    if (!reviewer && ((w.late && !booked(w)) || w.pay === 'failed')) return -1
    return group(w)
  }
  visible.sort((a, b) => priority(a) - priority(b) || b.date.localeCompare(a.date))
  const label = isLedger
    ? t('Payment ledger', 'سجل الدفعات')
    : isInputs
      ? t('Salary inputs', 'مدخلات الرواتب')
      : t('Payable runs', 'دفعات الرواتب')
  const summary = isLedger
    ? t(
        'Match acknowledged payments to statements. Keep corrections linked to the original line.',
        'طابق الدفعات المؤكّدة مع كشف الحساب وتابع كل تصحيح من القيد الأصلي.',
      )
    : reviewer
      ? t(
          'Check the source and amount before authorizing each line.',
          'تحقّق من المستند والمبلغ قبل اعتماد كل بند.',
        )
      : isInputs
        ? t(
            'Start from verified shifts. A second operator reviews every pay line.',
            'ابدأ من الورديات المُعتمدة. يراجع موظف آخر كل بند قبل الصرف.',
          )
        : t(
            'Track each line from approval to bank acknowledgement.',
            'تابع كل بند من الاعتماد إلى تأكيد البنك.',
          )
  return (
    <Page
      eyebrow={reviewer ? t('Independent review', 'المراجعة المستقلة') : t('Payroll', 'الرواتب')}
      title={label}
      sub={summary}
      actions={
        isInputs && !reviewer ? (
          <>
            <Button variant="secondary" onClick={() => setImporting(true)}>
              <FileUp size={16} aria-hidden />
              {t('Import CSV', 'استيراد CSV')}
            </Button>
            <Button onClick={() => setCreating(true)}>
              <Plus size={17} aria-hidden />
              {t('New input', 'إدخال راتب')}
            </Button>
          </>
        ) : (
          <Pill tone={reviewer ? 'blue' : 'neutral'}>
            {reviewer ? <ShieldCheck size={14} aria-hidden /> : <Landmark size={14} aria-hidden />}
            {reviewer ? t('Approval only', 'للاعتماد فقط') : t('Preparation only', 'للإعداد فقط')}
          </Pill>
        )
      }
    >
      <div className="pr-root">
        <div className="pr-overview">
          <div className="pr-overview-top">
            <div>
              <div className="small muted">
                {isLedger
                  ? t('Paid less reversals', 'المدفوع بعد العكس')
                  : isInputs
                    ? t('Projected · unsubmitted lines', 'المتوقّع للبنود غير المرسلة')
                    : t('In progress · unpaid', 'قيد المعالجة · لم تُدفع')}
              </div>
              <strong className="pr-amount">
                <bdi>
                  {money(
                    amount(
                      rows.filter((w) => (isLedger ? booked(w) : isInputs ? needsInput(w) : !booked(w))),
                    ),
                  )}
                </bdi>
              </strong>
            </div>
            <div className="pr-period">
              <select
                aria-label={t('Pay period', 'شهر الاستحقاق')}
                value={month}
                onChange={(e) => {
                  setMonth(e.target.value)
                  setBucket(-1)
                }}
              >
                <option value="">{t('All periods', 'كل الأشهر')}</option>
                {periods.map((p) => (
                  <option key={p} value={p}>
                    {periodName(p)}
                  </option>
                ))}
              </select>
              <span className="small muted">
                {t('As of', 'حتى')} <bdi>{today}</bdi>
              </span>
            </div>
          </div>
          <div className="pr-breakdown">
            {groups.map((list, i) => (
              <button
                key={i}
                type="button"
                aria-pressed={bucket === i}
                onClick={() => setBucket(bucket === i ? -1 : i)}
              >
                <span className="pr-meter" aria-hidden="true">
                  <span style={{ width: `${rows.length ? Math.round((list.length / rows.length) * 100) : 0}%` }} />
                </span>
                <span className="pr-tag">
                  <bdi>{list.length}</bdi>
                  {names[i]} <ArrowUpRight size={14} aria-hidden />
                </span>
                <strong className="num">
                  <bdi>{money(amount(list))}</bdi>
                </strong>
              </button>
            ))}
          </div>
        </div>
        <Panel
          className="pr-items"
          title={
            <>
              {bucket < 0 ? t('All lines', 'كل البنود') : names[bucket]}{' '}
              <bdi className="small muted">{visible.length}</bdi>
            </>
          }
          action={
            <label className="pr-search">
              <Search aria-hidden size={16} />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label={t('Search pay lines', 'البحث في بنود الرواتب')}
                placeholder={t('Worker, company or ID', 'اسم الموظف أو الشركة أو الرقم')}
              />
            </label>
          }
        >
          <div className="list">
            {visible.map((w) => {
              const record = readRecord(data, w, t)
              const name = ar ? w.workerAr : w.worker
              return (
                <Row
                  key={w.id}
                  id={w.id}
                  onClick={() => open(w.id)}
                  start={<Avatar name={name} />}
                  title={
                    <span className="pr-line-name">
                      {name}
                      {w.late && !booked(w) && <Pill tone="warn">{t('Late', 'متأخّر')}</Pill>}
                    </span>
                  }
                  sub={
                    <span className="pr-source">
                      <bdi>{w.id}</bdi> · {ar ? w.companyAr : w.company} · <bdi>{w.hours}</bdi> {t('h', 'س')}
                      {contractFor(data, w.id) && (
                        <>
                          {' '}
                          · <bdi>{contractFor(data, w.id)?.id}</bdi>
                        </>
                      )}
                      {record.run !== '—' && (
                        <>
                          {' '}
                          · <bdi>{record.run}</bdi>
                        </>
                      )}
                    </span>
                  }
                  end={
                    <span className="pr-line-end">
                      <PayStatus job={w} />
                      <strong className="num">
                        <bdi>{money(totalPay(w))}</bdi>
                      </strong>
                    </span>
                  }
                />
              )
            })}
          </div>
          {!visible.length && (
            <Empty
              title={t('No matching pay lines', 'لا توجد بنود مطابقة')}
              text={t('Try another period or clear your filters.', 'جرّب شهرًا آخر أو امسح عوامل التصفية.')}
              action={
                <Button
                  variant="secondary"
                  onClick={() => {
                    setBucket(-1)
                    setMonth('')
                    setQuery('')
                  }}
                >
                  {t('Clear filters', 'مسح عوامل التصفية')}
                </Button>
              }
            />
          )}
        </Panel>
      </div>
      {selected && <PayTransfer w={selected} key={selected.id} />}
      {detail && !selected && (
        <Empty
          title={t('Pay line unavailable', 'بند الراتب غير متاح')}
          action={<Button onClick={close}>{t('Back to queue', 'العودة إلى القائمة')}</Button>}
        />
      )}
      {importing && <SalaryInput onClose={() => setImporting(false)} />}
      {fresh && (
        <SalaryInput
          job={fresh}
          onClose={() => {
            setFresh(undefined)
          }}
        />
      )}
      {creating && (
        <Modal title={t('New salary input', 'إدخال راتب جديد')} onClose={() => setCreating(false)}>
          <div className="stack">
            <p className="small muted">
              {t(
                'Choose a verified placement. This starts a new pay line and does not open an existing one.',
                'اختر تكليفًا مُحقَّقًا. يبدأ هذا بندًا جديدًا ولا يفتح بندًا موجودًا.',
              )}
            </p>
            {assigned.filter((w) => needsInput(w) && w.bankReady).length ? (
              <div className="list">
                {assigned
                  .filter((w) => needsInput(w) && w.bankReady)
                  .map((w) => (
                    <button
                      key={w.id}
                      type="button"
                      className="record"
                      data-input={w.id}
                      onClick={() => {
                        setFresh(w)
                        setCreating(false)
                      }}
                    >
                      <span className="row-text">
                        <bdi>{ar ? w.workerAr : w.worker}</bdi>
                        <span className="row-sub">
                          <bdi>{w.id}</bdi> · <bdi>{w.hours}</bdi> {t('h', 'س')} · {money(w.rate)}
                        </span>
                      </span>
                    </button>
                  ))}
              </div>
            ) : (
              <Empty title={t('No verified placements are waiting', 'لا توجد تكليفات مُحقَّقة بانتظار الإدخال')} />
            )}
          </div>
        </Modal>
      )}
    </Page>
  )
}
