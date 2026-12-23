import { useState } from 'react'
import { BadgeCheck, Check, Clock3, ShieldCheck } from 'lucide-react'
import { useHub } from './hub'
import { Button, Field, Inspector, KV, Modal, Notice, Pill } from './ui'
import { type Work, type T } from './model'
import {
  amountChanged,
  available,
  basePay,
  booked,
  documentCodes,
  payLabel,
  readRecord,
  reasonRequired,
  receipt,
  recordStep,
  reference,
  totalPay,
  verb,
  type PayrollAction,
} from './payroll-engine'
import { SalaryInput } from './SalaryInput'
import { contractFor } from './loop'
import { Thread } from './contracts'
import { decimal } from './salary-file'

function explanation(action: PayrollAction, t: T) {
  return {
    bank: t(
      'Confirm the new bank verification on file. Account details stay private.',
      'أكّد التحقّق الجديد من حساب المستفيد. تبقى بيانات الحساب سرّية.',
    ),
    prepare: t('Submit the line to an independent reviewer.', 'أرسل البند إلى مراجع مستقلّ.'),
    approve: t(
      'Approve this pay line for bank preparation. Payment remains outstanding.',
      'اعتمد بند الراتب لتجهيز ملف البنك. يبقى المبلغ مستحقًا حتى يؤكّد البنك الدفع.',
    ),
    return: t(
      'Send this line back to payroll and explain what needs to change.',
      'أعِد هذا البند إلى قسم الرواتب وحدّد التعديل المطلوب.',
    ),
    ready: t(
      'Check the approved amount and verified beneficiary. This step records readiness only.',
      'راجع المبلغ المعتمد والمستفيد. تسجّل هذه الخطوة جاهزية الملف فقط.',
    ),
    dispatch: t(
      'Record the file handoff. The worker will see a transfer awaiting bank confirmation.',
      'سجّل تسليم الملف. سيظهر للموظف أنّ التحويل بانتظار تأكيد البنك.',
    ),
    acknowledge: t(
      'Match the credited amount to the bank acknowledgement. The worker will see Paid.',
      'طابق المبلغ المودع مع تأكيد البنك. ستظهر للموظف حالة «تم الدفع».',
    ),
    fail: t(
      'Hold this transfer for a corrected input and another independent approval.',
      'أوقف التحويل لتصحيح البيانات وإعادة اعتمادها من مراجع مستقلّ.',
    ),
    reconcile: t(
      'Match the acknowledged payment to the statement. This step closes the pay line.',
      'طابق الدفعة المؤكدة مع كشف الحساب لإقفال بند الراتب.',
    ),
    requestReversal: t(
      'Give the reason for reversing the entire line. The original remains paid until a second reviewer approves the reversal.',
      'وضّح سبب عكس البند بالكامل. يبقى الراتب مسجّلًا كدفعة حتى يعتمد مراجع آخر عكس القيد.',
    ),
    reverse: t(
      'Post an offsetting entry and keep the original receipt. This records a ledger correction only. No funds move.',
      'يُسجَّل قيد معاكس ويُحفَظ الإيصال الأصلي. هذا تصحيح محاسبي فقط، ولا تُحوّل أي مبالغ.',
    ),
    decline: t(
      'Keep the payment as recorded and explain your decision.',
      'أبقِ الدفعة كما سُجّلت ووضّح سبب قرارك.',
    ),
  }[action]
}

function ConfirmStep({ w, action, finish }: { w: Work; action: PayrollAction; finish: () => void }) {
  const { t, data, mutate, person, role, notify, ar, money } = useHub()
  const record = readRecord(data, w, t)
  const ref = documentCodes[action]
  const [note, setNote] = useState(() =>
    ref ? ref + '-' + (record.run === '—' ? w.id : record.run + '-' + w.id.slice(2)) : '',
  )
  const [amount, setAmount] = useState((totalPay(w) / 1000).toFixed(3))
  const checkAmount = action === 'reconcile' || action === 'acknowledge'
  const mismatch = checkAmount && decimal(amount, 3) !== totalPay(w)
  const destructive = ['fail', 'requestReversal', 'reverse', 'decline', 'return'].includes(action)
  const required = reasonRequired(action) || Boolean(ref)

  function commit() {
    if (mismatch || (required && !note.trim())) return
    const message = receipt(action, t) + ' · ' + w.id
    let written = false
    if (
      mutate(message, (draft) => {
        written = recordStep(draft, w.id, action, role, person, note.trim(), t)
      })
    ) {
      if (!written) notify(t('This action is no longer available.', 'لم يعد الإجراء متاحًا.'))
      finish()
    }
  }

  return (
    <Modal
      title={verb(action, t)}
      onClose={finish}
      actions={
        <>
          <Button variant="quiet" onClick={finish}>
            {t('Cancel', 'إلغاء')}
          </Button>
          <Button
            variant={destructive ? 'danger' : 'primary'}
            disabled={mismatch || (required && !note.trim())}
            onClick={commit}
          >
            {t('Confirm', 'تأكيد')}
          </Button>
        </>
      }
    >
      <div className="stack">
        <div className="pr-check">
          <div className="between">
            <strong>{ar ? w.workerAr : w.worker}</strong>
            <bdi>{w.id}</bdi>
          </div>
          <KV label={t('Pay line', 'بند الراتب')} value={<bdi>{record.run}</bdi>} />
          <KV
            label={action === 'reverse' ? t('Reversal', 'قيد عكسي') : t('Net pay', 'صافي الراتب')}
            value={
              <strong>
                <bdi>{money(action === 'reverse' ? -totalPay(w) : totalPay(w))}</bdi>
              </strong>
            }
          />
          {record.reversal && (
            <div>
              <bdi>{record.reversal.by}</bdi> · <bdi>{record.reversal.reason}</bdi>
            </div>
          )}
        </div>
        <p>{explanation(action, t)}</p>
        {required && (
          <Field label={ref ? t('Receipt reference', 'مرجع الإيصال') : t('Reason', 'السبب')}>
            <input
              type="text"
              dir="auto"
              value={note}
              maxLength={160}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
        )}
        {checkAmount && (
          <>
            <Field label={t('Amount on record (KWD)', 'المبلغ في المستند (د.ك.)')}>
              <input
                inputMode="decimal"
                dir="ltr"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </Field>
            {mismatch && (
              <Notice tone="bad">
                {t(
                  'The amount differs. Check the statement before continuing.',
                  'المبلغ غير مطابق. راجع كشف الحساب قبل المتابعة.',
                )}
              </Notice>
            )}
          </>
        )}
        <div className="line muted small">
          <ShieldCheck size={16} aria-hidden />
          {t('Recorded by', 'التسجيل باسم')} · {person}
        </div>
      </div>
    </Modal>
  )
}

export function PayStatus({ job }: { job: Work }) {
  const { t, data } = useHub()
  if (data.payrollExtra?.records[job.id]?.reversal)
    return <Pill tone="warn">{t('Reversal requested', 'طلب عكس القيد')}</Pill>
  if (!job.bankReady && !booked(job))
    return <Pill tone="bad">{t('Missing bank details', 'بيانات البنك ناقصة')}</Pill>
  return (
    <Pill
      tone={
        booked(job)
          ? 'good'
          : job.pay === 'failed'
            ? 'bad'
            : job.pay === 'reversed'
              ? 'warn'
              : job.pay === 'none'
                ? 'neutral'
                : 'blue'
      }
    >
      {payLabel(job.pay, t)}
    </Pill>
  )
}

function timeline(w: Work) {
  const order = ['prepared', 'approved', 'ready', 'dispatched', 'paid', 'reconciled'] as const
  const stages: Work['pay'][] = [...order]
  const through = w.pay === 'failed' ? 4 : w.pay === 'reversed' ? 5 : stages.indexOf(w.pay) + 1
  return { stages, through }
}

export function PayTransfer({ w }: { w: Work }) {
  const { data, t, person, role, ar, money } = useHub()
  const [action, setAction] = useState<PayrollAction>()
  const record = readRecord(data, w, t)
  const permitted = available(w, record, role, person)
  const { entry, events } = record
  const { stages, through } = timeline(w)
  const nextAction = permitted[0]
  const finish = () => setAction(undefined)
  const label = (k: PayrollAction) =>
    k === 'prepare'
      ? w.pay === 'none'
        ? t('Prepare salary', 'إعداد الراتب')
        : t('Prepare correction', 'إعداد التصحيح')
      : verb(k, t)

  return (
    <Inspector
      title={ar ? w.workerAr : w.worker}
      sub={w.id + ' · ' + (ar ? w.companyAr : w.company)}
      actions={
        permitted.length > 0 ? (
          <div className="line">
            {permitted.map((k, i) => (
              <Button variant={i ? 'secondary' : 'primary'} key={k} onClick={() => setAction(k)}>
                {label(k)}
              </Button>
            ))}
          </div>
        ) : undefined
      }
    >
      <div className="stack">
        <section className="pr-receipt">
          <div className="between">
            <PayStatus job={w} />
            <bdi className="small">{record.run}</bdi>
          </div>
          <strong className="pr-amount">
            <bdi>{money(totalPay(w))}</bdi>
          </strong>
          {contractFor(data, w.id) && (
            <div className="small">
              {t('Contract', 'العقد')} · <bdi>{contractFor(data, w.id)?.id}</bdi>
              {' · '}
              {t('Approved hours', 'الساعات المعتمدة')} · <bdi>{reference(w)}</bdi>
            </div>
          )}
          <Thread jobId={w.id} />
          <div className="small">
            {w.pay === 'reversed' ? (
              t('Original payment · reversed in full', 'الدفعة الأصلية · عُكس القيد بالكامل')
            ) : (
              <>
                {' '}
                <bdi>
                  {w.hours} × {money(w.rate)}
                </bdi>{' '}
                {w.adjustment !== 0 && (
                  <bdi>
                    {w.adjustment > 0 ? '+ ' : ''}
                    {money(w.adjustment)}
                  </bdi>
                )}
              </>
            )}
          </div>
          <ol className="pr-rail">
            {stages.map((stage, i) => (
              <li
                key={stage}
                className={i < through ? 'pr-done' : ''}
                aria-current={w.pay === stage ? 'step' : undefined}
              >
                {i < through ? <Check size={14} aria-hidden /> : <span />}
                {stage === 'prepared'
                  ? t('Prepared', 'الإعداد')
                  : stage === 'dispatched'
                    ? t('Dispatched', 'الإرسال')
                    : payLabel(stage, t)}
              </li>
            ))}
          </ol>
        </section>
        {amountChanged(w, record) && (
          <Notice tone="bad">
            {t(
              'The pay amount or shift changed after submission. Return this line for a fresh review.',
              'تغيّر مبلغ الراتب أو تفاصيل الوردية بعد الإرسال. أعِد البند لمراجعته من جديد.',
            )}
          </Notice>
        )}
        {record.reversal && (
          <Notice tone="warn" title={t('Reversal awaiting review', 'طلب عكس بانتظار المراجعة')}>
            <bdi>{record.reversal.by}</bdi> · <bdi>{record.reversal.reason}</bdi>
          </Notice>
        )}
        {w.late && !booked(w) && (
          <Notice tone="warn">
            {t(
              'Overdue pay. Check for late corrections before approval.',
              'تأخّر صرف الراتب. راجع أي تصحيحات متأخّرة قبل الاعتماد.',
            )}
          </Notice>
        )}
        {nextAction && nextAction !== 'prepare' && (
          <p className="small muted">{explanation(nextAction, t)}</p>
        )}
        {!permitted.length && !record.reversal && !amountChanged(w, record) && (
          <Notice>
            {role === 'approver'
              ? t(
                  'Only submitted lines or reversal requests can be approved.',
                  'تُعتمد البنود المرسلة للمراجعة وطلبات عكس القيود فقط.',
                )
              : t('Waiting for an independent payroll reviewer.', 'بانتظار مراجع مستقل من قسم الرواتب.')}
          </Notice>
        )}
        <section className="tight">
          <h3>{t('Pay calculation', 'احتساب الراتب')}</h3>
          <KV label={t('Placement', 'التكليف')} value={ar ? w.titleAr : w.title} />
          <KV label={t('Period', 'الشهر')} value={<bdi>{entry.period}</bdi>} />
          <KV label={t('Effective date', 'تاريخ السريان')} value={<bdi>{entry.effective}</bdi>} />
          <KV
            label={t('Approved shift', 'الوردية المعتمدة')}
            value={
              <bdi>
                {w.date} · {reference(w)}
              </bdi>
            }
          />
          <KV label={t('Base pay', 'الأجر الأساسي')} value={<bdi>{money(basePay(w))}</bdi>} />
          <KV label={t('Adjustment', 'التسوية')} value={<bdi>{money(w.adjustment)}</bdi>} />
          {entry.reason && <KV label={t('Reason', 'السبب')} value={<bdi>{entry.reason}</bdi>} />}
          <KV label={t('Source', 'المصدر')} value={<bdi>{entry.source}</bdi>} />
          <KV
            label={t('Origin', 'طريقة الإدخال')}
            value={
              record.origin === 'csv'
                ? t('CSV import', 'استيراد CSV')
                : record.origin === 'entry'
                  ? t('Manual', 'يدوي')
                  : t('Verified shift', 'وردية مُحقّقة')
            }
          />
          <KV label={t('Prepared by', 'إعداد')} value={<bdi>{record.operator}</bdi>} />
          <KV
            label={t('Bank verification', 'التحقق البنكي')}
            value={
              w.bankReady ? (
                <span className="line">
                  <BadgeCheck size={16} aria-hidden />
                  {t('Verified', 'مكتمل')}
                </span>
              ) : (
                t('Missing', 'ناقص')
              )
            }
          />
        </section>
        {events.length > 0 && (
          <section className="tight">
            <h3>{t('Receipts', 'الإيصالات')}</h3>
            {[...events].reverse().map((e, i) => (
              <div className="pr-check" key={i}>
                <div className="between">
                  <strong>{receipt(e.action, t)}</strong>
                  <bdi>{money(e.amount)}</bdi>
                </div>
                <div className="line small muted">
                  <Clock3 size={14} aria-hidden />
                  <bdi>{e.run}</bdi>
                  <bdi>{e.actor}</bdi>
                </div>
                {e.input && (
                  <div className="small muted">
                    <bdi>{e.input.source}</bdi> · <bdi>{e.input.effective}</bdi> ·{' '}
                    <bdi>
                      {e.input.hours} × {e.input.rate}
                    </bdi>
                  </div>
                )}
                {e.note && (
                  <small>
                    <bdi>{e.note}</bdi>
                  </small>
                )}
              </div>
            ))}
          </section>
        )}
      </div>
      {action &&
        permitted.includes(action) &&
        (action === 'prepare' ? (
          <SalaryInput job={w} onClose={finish} />
        ) : (
          <ConfirmStep action={action} w={w} finish={finish} />
        ))}
    </Inspector>
  )
}
