import { useState } from 'react'
import { Check, ChevronDown, FileCheck2, Landmark, ReceiptText } from 'lucide-react'
import { today, type T, type Work } from './model'
import { useHub } from './hub'
import { Button, Field, Inspector, KV, Logo, Modal, Notice, Pill } from './ui'
import { contractFor } from './loop'
import { Thread } from './contracts'
import {
  actionsFor,
  invalidPosting,
  invoiceId,
  invoiceInfo,
  invoiceLabel,
  postInvoice,
  postingTitle,
  readFils,
  type PostingInput,
  type PostingKind,
} from './billingLedger'

export const dateText = (iso: string, ar: boolean) =>
  new Intl.DateTimeFormat(ar ? 'ar-KW-u-nu-latn' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kuwait',
  }).format(new Date(iso))

function actionText(kind: PostingKind, t: T) {
  return {
    draft: t('Create draft', 'إنشاء مسوّدة'),
    review: t('Mark reviewed', 'اعتماد المراجعة'),
    issue: t('Issue invoice', 'إصدار الفاتورة'),
    ack: t('Acknowledge invoice', 'تأكيد استلام الفاتورة'),
    report: t('Report transfer', 'إبلاغ عن تحويل'),
    receive: t('Record payment', 'تسجيل دفعة'),
    match: t('Reconcile payment', 'مطابقة الدفعة'),
    dispute: t('Dispute a line', 'اعتراض على بند'),
    credit: t('Issue credit note', 'إصدار إشعار دائن'),
    resolve: t('Uphold charge', 'تثبيت المبلغ'),
    returnReport: t('Return for correction', 'إرجاع للتصحيح'),
    confirm: t('Confirm statement', 'تأكيد كشف الحساب'),
  }[kind]
}

export function payLabel(s: Work['pay'], t: T) {
  return {
    none: t('Not prepared', 'لم يُجهّز'),
    prepared: t('Prepared', 'تم التجهيز'),
    approved: t('Approved', 'معتمد'),
    ready: t('Export ready', 'جاهز للتصدير'),
    dispatched: t('Dispatched', 'أُرسل للبنك'),
    paid: t('Paid', 'مدفوع'),
    failed: t('Failed', 'فشل التحويل'),
    reconciled: t('Reconciled', 'تمت المطابقة'),
    reversed: t('Reversed', 'عُكس القيد'),
  }[s]
}

function PostForm({
  job,
  kind,
  dismiss,
  submit,
}: {
  job: Work
  kind: PostingKind
  dismiss: () => void
  submit: (input: PostingInput) => void
}) {
  const { data, t, money, role, ar } = useHub()
  const { gross, due, report, receipt } = invoiceInfo(data, job)
  const takesMoney = ['report', 'receive', 'credit'].includes(kind)
  const takesReference = ['report', 'receive'].includes(kind)
  const takesReason = ['dispute', 'credit', 'resolve', 'returnReport'].includes(kind)
  const locked = kind === 'receive' && !!report
  const [amount, setAmount] = useState(() => ((locked ? (report?.amount ?? 0) : due) / 1000).toFixed(3))
  const [reference, setReference] = useState(locked ? (report?.reference ?? '') : '')
  const [note, setNote] = useState('')
  const [attempted, setAttempted] = useState(false)
  const input = { kind, amount: readFils(amount), reference, note }
  const error = invalidPosting(data, job, role, input, t)
  const help: Partial<Record<PostingKind, string>> = {
    issue: t(
      'Issuing makes the reviewed invoice visible to this branch. Corrections require a credit note.',
      'تظهر الفاتورة لهذا الفرع بعد إصدارها. يتطلّب التصحيح إشعارًا دائنًا.',
    ),
    report: t(
      'Share a transfer reference with Finance. The balance stays open until Finance records the receipt.',
      'شارك مرجع التحويل مع فريق المالية. يبقى الرصيد مستحقًا حتى تسجيل الدفعة.',
    ),
    receive: t(
      'Record only a confirmed receipt. You will match it to its statement entry next.',
      'سجّل الدفعة بعد تأكيد استلامها فقط. طابقها بعد ذلك مع كشف الحساب.',
    ),
    match: t(
      'Check the amount and reference against the statement before confirming.',
      'راجع المبلغ والمرجع في كشف الحساب قبل التأكيد.',
    ),
    dispute: t(
      'Tell Finance which hours or charges need review. Payment recording pauses while this line is under review.',
      'حدّد لفريق المالية الساعات أو الرسوم المطلوب مراجعتها. يتوقّف تسجيل الدفعات لهذا البند حتى انتهاء المراجعة.',
    ),
    credit: t(
      'Apply a credit to the disputed line. The original invoice stays unchanged.',
      'أضف إشعارًا دائنًا للبند المعترض عليه. تبقى الفاتورة الأصلية كما هي.',
    ),
    resolve: t(
      'Explain to the employer why the charge stands. The balance will not change.',
      'وضّح لصاحب العمل سبب تثبيت المبلغ. لن يتغيّر الرصيد.',
    ),
    returnReport: t(
      'Ask the employer to check the reported payment. No receipt will be recorded.',
      'اطلب من صاحب العمل مراجعة بلاغ التحويل. لن تُسجّل دفعة.',
    ),
    confirm: t('Confirm that this invoice agrees with your own records.', 'أكّد تطابق الفاتورة مع سجلاتك.'),
  }
  return (
    <Modal
      title={actionText(kind, t)}
      onClose={dismiss}
      actions={
        <>
          <Button variant="secondary" onClick={dismiss}>
            {t('Cancel', 'إلغاء')}
          </Button>
          <Button type="submit" form="invoice-post">
            {t('Confirm', 'تأكيد')}
          </Button>
        </>
      }
    >
      <form
        id="invoice-post"
        className="stack"
        onSubmit={(event) => {
          event.preventDefault()
          setAttempted(true)
          if (!error) submit(input)
        }}
      >
        <div className="tight">
          <div className="between">
            <strong>{ar ? job.companyAr : job.company}</strong>
            <bdi>{invoiceId(job.id)}</bdi>
          </div>
          <span className="small muted">
            {ar ? job.titleAr : job.title} · <bdi>{job.id}</bdi> · {dateText(job.date, ar)}
          </span>
          <KV label={t('Invoice total', 'إجمالي الفاتورة')} value={<bdi>{money(gross)}</bdi>} />
          <KV label={t('Balance due', 'الرصيد المستحق')} value={<bdi>{money(due)}</bdi>} />
        </div>
        <Notice>{help[kind]}</Notice>
        {kind === 'match' && receipt && (
          <div className="between">
            <bdi>{receipt.reference}</bdi>
            <strong>
              <bdi>{money(receipt.amount ?? 0)}</bdi>
            </strong>
          </div>
        )}
        {takesMoney && (
          <Field label={t('Amount (KWD)', 'المبلغ (د.ك)')}>
            <input
              required
              dir="ltr"
              inputMode="decimal"
              readOnly={locked}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </Field>
        )}
        {takesReference && (
          <Field label={t('Transfer reference', 'مرجع التحويل')}>
            <input
              required
              dir="auto"
              maxLength={36}
              readOnly={locked}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
            />
          </Field>
        )}
        {takesReason && (
          <Field label={t('Reason shared with the other party', 'السبب الظاهر للطرف الآخر')}>
            <textarea
              required
              dir="auto"
              rows={3}
              maxLength={300}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
        )}
        {(kind === 'receive' || kind === 'credit') && !error && (
          <KV
            label={t('Balance after posting', 'الرصيد بعد التسجيل')}
            value={<bdi>{money(due - input.amount)}</bdi>}
          />
        )}
        {attempted && error && <Notice tone="bad">{error}</Notice>}
      </form>
    </Modal>
  )
}

export function Invoice({ job }: { job: Work }) {
  const { data, role, ar, t, money, mutate, person, notify } = useHub()
  const [form, setForm] = useState<PostingKind | null>(null)
  const v = invoiceInfo(data, job)
  const available = actionsFor(data, job, role)
  const number = invoiceId(job.id)
  const client = ar ? job.companyAr : job.company
  const owner = role === 'owner'
  const balanceLabel = v.issued
    ? t('Balance due', 'الرصيد المستحق')
    : t('Billable amount', 'المبلغ القابل للفوترة')
  const commit = (input: PostingInput) => {
    const err = invalidPosting(data, job, role, input, t)
    if (err) return notify(err)
    const label = postingTitle(input.kind, t) + ' · ' + number
    if (
      mutate(label, (draft) => {
        postInvoice(draft, job.id, role, person, input)
      })
    )
      setForm(null)
  }
  const buttons = available.map((kind, index) => (
    <Button
      key={kind}
      variant={index > 0 ? 'secondary' : 'primary'}
      onClick={() => (['draft', 'review', 'ack'].includes(kind) ? commit({ kind }) : setForm(kind))}
    >
      {index === 0 && <FileCheck2 size={16} />}
      {actionText(kind, t)}
    </Button>
  ))

  return (
    <Inspector
      title={
        v.issued
          ? number
          : job.invoice === 'none'
            ? t('Billable shift', 'وردية للفوترة')
            : t('Invoice draft', 'مسوّدة الفاتورة')
      }
      sub={client + ' · ' + (ar ? job.locationAr : job.location)}
      actions={buttons.length > 0 ? buttons : undefined}
    >
      <div className="stack">
        {!owner && (
          <div className="bill-pair">
            <div>
              <span>{t('Client invoice', 'فاتورة العميل')}</span>
              <strong>{invoiceLabel(job, t)}</strong>
            </div>
            <div>
              <span>{t('Worker pay', 'أجر الموظف')}</span>
              <strong>{payLabel(job.pay, t)}</strong>
            </div>
          </div>
        )}
        {v.stale ? (
          <Notice tone="warn">
            {t(
              'The source shift has changed. Verify the hours again before billing.',
              'تغيّرت الوردية الأصلية. تحقّق من الساعات مجددًا قبل الفوترة.',
            )}
          </Notice>
        ) : v.hold ? (
          <Notice tone="warn" title={t('Disputed charge', 'اعتراض على المبلغ')}>
            <bdi>
              {job.dispute ||
                t('Please recheck the approved shift hours.', 'يرجى مراجعة ساعات الوردية المعتمدة.')}
            </bdi>
          </Notice>
        ) : v.report ? (
          <Notice title={t('Awaiting receipt check', 'بانتظار التحقق من الدفعة')}>
            <bdi>{v.report.reference}</bdi> · <bdi>{money(v.report.amount ?? 0)}</bdi>
          </Notice>
        ) : v.receipt ? (
          <Notice title={t('Payment recorded · awaiting reconciliation', 'سُجّلت الدفعة وبانتظار المطابقة')}>
            <bdi>{v.receipt.reference}</bdi> · <bdi>{money(v.receipt.amount ?? 0)}</bdi>
          </Notice>
        ) : v.settled ? (
          <Notice tone="good">
            {v.confirmed
              ? t('Employer confirmed the statement.', 'أكّد صاحب العمل كشف الحساب.')
              : t('No outstanding balance.', 'لا يوجد رصيد مستحق.')}
          </Notice>
        ) : job.invoice === 'draft' ? (
          <Notice>
            {t(
              'Check the approved hours and contract rate before marking this draft reviewed.',
              'راجع الساعات المعتمدة وسعر العقد قبل اعتماد المسوّدة.',
            )}
          </Notice>
        ) : v.issued && !v.ack ? (
          <Notice>
            {owner
              ? t(
                  'Confirm receipt or raise a concern about this charge.',
                  'أكّد استلام الفاتورة أو اعترض على المبلغ.',
                )
              : t('Awaiting employer acknowledgement.', 'بانتظار تأكيد الاستلام من صاحب العمل.')}
          </Notice>
        ) : null}
        <article className="bill-sheet">
          <div className="between">
            <div className="line">
              <Logo n={job.org} />
              <strong>{client}</strong>
            </div>
            <Pill tone={v.hold || v.age ? 'warn' : v.settled ? 'good' : 'blue'}>{invoiceLabel(job, t)}</Pill>
          </div>
          <div className="tight">
            <div className="small muted">{balanceLabel}</div>
            <bdi className="bill-amount">{money(v.due)}</bdi>
            {v.issued ? (
              <div className="bill-dates">
                <span>
                  {t('Issued', 'تاريخ الإصدار')}
                  <bdi>{dateText(v.issued, ar)}</bdi>
                </span>
                <span>
                  {t('Due', 'الاستحقاق')}
                  <bdi>{dateText(v.dueDate, ar)}</bdi>
                </span>
              </div>
            ) : (
              <p className="small muted">
                {t('Payment due 14 days after issue.', 'تستحق الدفعة بعد ١٤ يومًا من الإصدار.')}
              </p>
            )}
            {v.age > 0 && (
              <div>
                <Pill tone="bad">{t(v.age + ' days overdue', 'متأخرة منذ ' + v.age + ' يومًا')}</Pill>
              </div>
            )}
          </div>
          <div className="bill-rule" />
          <div className="tight">
            <div className="between">
              <strong>{ar ? job.titleAr : job.title}</strong>
              <bdi>{job.id}</bdi>
            </div>
            <span className="small muted">
              {ar ? job.locationAr : job.location} · {dateText(v.terms.day, ar)}
            </span>
            <div className="between">
              <span className="small">
                <bdi>{v.terms.hours}</bdi> {t('h', 'ساعة')} × <bdi>{money(v.terms.tariff)}</bdi>
              </span>
              <bdi className="strong">{money(v.gross)}</bdi>
            </div>
            <details className="bill-source">
              <summary>
                <ReceiptText size={16} />
                {t('Line sources', 'مصادر البند')}
                <ChevronDown size={15} />
              </summary>
              <KV label={t('Approved time', 'ساعات معتمدة')} value={<bdi>{'TS-' + job.id}</bdi>} />
              <KV
                label={t('Approved hours', 'الساعات المعتمدة')}
                value={
                  <bdi>
                    {v.terms.hours} {t('h', 'س')}
                  </bdi>
                }
              />
              {contractFor(data, job.id) ? (
                <KV
                  label={t('Contract', 'العقد')}
                  value={<bdi>{contractFor(data, job.id)?.id}</bdi>}
                />
              ) : (
                <KV
                  label={t('Service agreement', 'اتفاقية الخدمة')}
                  value={<bdi>{'AG-' + (job.org + 1) + '-' + (job.branch + 1)}</bdi>}
                />
              )}
              <Thread jobId={job.id} />
            </details>
          </div>
          <div className="bill-rule" />
          <div className="tight">
            <KV label={t('Original total', 'الإجمالي الأصلي')} value={<bdi>{money(v.gross)}</bdi>} />
            <KV label={t('Credit notes', 'الإشعارات الدائنة')} value={<bdi>{money(-job.credit || 0)}</bdi>} />
            <KV label={t('Receipts', 'الدفعات المستلمة')} value={<bdi>{money(-job.received || 0)}</bdi>} />
            <KV
              label={balanceLabel}
              value={
                <strong>
                  <bdi>{money(v.due)}</bdi>
                </strong>
              }
            />
          </div>
        </article>
        <section className="tight">
          <h3>{t('Invoice history', 'سجل الفاتورة')}</h3>
          {v.events.length === 0 && (
            <p className="muted small">
              {t('Verified hours are ready to bill.', 'الساعات المدقّقة جاهزة للفوترة.')}
            </p>
          )}
          {[...v.events].reverse().map((event, i) => (
            <div className="bill-event" key={v.events.length - i}>
              {event.kind === 'receive' ? <Landmark size={16} /> : <Check size={16} />}
              <div className="tight">
                <div className="between">
                  <strong>{postingTitle(event.kind, t)}</strong>
                  {event.amount !== undefined && <bdi>{money(event.amount)}</bdi>}
                </div>
                <div className="muted small">
                  {event.by && (
                    <>
                      <bdi>{event.by}</bdi> ·{' '}
                    </>
                  )}
                  {event.date === today ? t('Today', 'اليوم') : dateText(event.date, ar)}
                  {event.reference && (
                    <>
                      {' '}
                      · <bdi>{event.reference}</bdi>
                    </>
                  )}
                </div>
                {event.note && <p dir="auto">{event.note}</p>}
              </div>
            </div>
          ))}
        </section>
      </div>
      {form && <PostForm kind={form} job={job} dismiss={() => setForm(null)} submit={commit} />}
    </Inspector>
  )
}
