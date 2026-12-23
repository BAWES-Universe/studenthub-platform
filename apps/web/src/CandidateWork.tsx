import { useState } from 'react'
import { BadgeCheck, CircleHelp, Clock3, LogIn, LogOut, Minus, Plus, Wallet } from 'lucide-react'
import { useHub } from './hub'
import { Button, Field, Inspector, KV, Logo, Modal, Notice, Pill, Stat } from './ui'
import type { Work, T } from './model'
import { dateLabel, extras, period, workedHours } from './candidateActions'

function paid(j: Work) {
  return j.pay === 'paid' || j.pay === 'reconciled'
}
export function payAmount(j: Work) {
  return Math.round(j.rate * j.hours) + j.adjustment
}
export function shiftLabel(j: Work, t: T) {
  return {
    scheduled: t('Scheduled', 'مجدولة'),
    working: t('In progress', 'جارية'),
    submitted: t('Awaiting employer', 'بانتظار صاحب العمل'),
    correction: t('Correction requested', 'طلب تعديل'),
    approved: t('Hours approved', 'الساعات معتمدة'),
    verified: t('Verified', 'تم التحقّق'),
    absent: t('Absent', 'غياب'),
  }[j.shift]
}
function payStage(j: Work, t: T) {
  return {
    none:
      j.shift === 'approved'
        ? t('Awaiting checks', 'بانتظار التحقق')
        : t('Awaiting payroll', 'بانتظار إعداد الراتب'),
    prepared: t('Awaiting approval', 'بانتظار الاعتماد'),
    approved: t('Pay approved', 'اعتُمد الأجر'),
    ready: t('Bank file ready', 'ملف البنك جاهز'),
    dispatched: t('Awaiting bank', 'بانتظار البنك'),
    paid: t('Paid', 'مدفوع'),
    reconciled: t('Reconciled', 'تمت المطابقة'),
    failed: t('Transfer failed', 'تعذّر التحويل'),
    reversed: t('Reversed', 'عُكست الدفعة'),
  }[j.pay]
}
export function payLabel(j: Work, t: T) {
  if (j.late && !paid(j) && j.pay !== 'failed' && j.pay !== 'reversed') return t('Overdue', 'متأخّر')
  return payStage(j, t)
}

export function Earnings({ jobs }: { jobs: Work[] }) {
  const { t, money } = useHub()
  const booked = jobs.filter(paid)
  const due = jobs.filter((j) => !paid(j) && j.pay !== 'reversed')
  const total = (items: Work[]) => items.reduce((sum, j) => sum + payAmount(j), 0)
  return (
    <div className="grid2">
      <Stat
        label={t('Paid to date', 'المدفوع حتى الآن')}
        icon={<BadgeCheck size={17} />}
        value={<bdi>{money(total(booked))}</bdi>}
        hint={t('Bank-confirmed payments', 'دفعات أكّدها البنك')}
      />
      <Stat
        label={t('Estimated outstanding', 'المتبقّي التقديري')}
        icon={<Wallet size={17} />}
        value={<bdi>{money(total(due))}</bdi>}
        hint={t('Approved hours, excluding reversals', 'الساعات المعتمدة باستثناء الدفعات المعكوسة')}
      />
    </div>
  )
}

function PayDetails({ job: j }: { job: Work }) {
  const { t, money } = useHub()
  const explanation = {
    none: t(
      'The pay team will check the approved hours before preparing your payment.',
      'سيراجع فريق الرواتب الساعات المعتمدة قبل إعداد الدفعة.',
    ),
    prepared: t(
      'A second person must review this amount before it can go to the bank.',
      'يجب أن يراجع شخص آخر المبلغ قبل إرساله إلى البنك.',
    ),
    approved: t(
      'The amount is approved. The transfer has not been submitted.',
      'اعتُمد المبلغ ولم يُرسَل التحويل بعد.',
    ),
    ready: t(
      'The payment file is ready. The bank has not received it yet.',
      'ملف الدفع جاهز ولم يُرسَل إلى البنك بعد.',
    ),
    dispatched: t(
      'The transfer was submitted. We are waiting for the bank to confirm payment.',
      'أُرسل التحويل وننتظر تأكيد الدفع من البنك.',
    ),
    paid: t(
      'The bank confirmed payment. The pay team will match the entry against its records.',
      'أكّد البنك الدفع. سيطابق فريق الرواتب الدفعة مع سجلاته.',
    ),
    reconciled: t(
      'The bank confirmed payment and the pay team matched the amount.',
      'أكّد البنك الدفع وطابق فريق الرواتب المبلغ مع سجلاته.',
    ),
    failed: t(
      'The transfer failed. Contact support to check the next step. Do not include bank details.',
      'تعذّر التحويل. تواصلي مع الدعم لمعرفة الخطوة التالية من دون ذكر بياناتكِ المصرفية.',
    ),
    reversed: t(
      'This payment was reversed. It is excluded from the paid total. Contact support for an update.',
      'عُكست هذه الدفعة واستُبعدت من إجمالي المبالغ المدفوعة. تواصلي مع الدعم لمعرفة المستجدات.',
    ),
  }[j.pay]
  return (
    <>
      <div className="sh-summary">
        <div className="between">
          <span className="small muted">
            {paid(j)
              ? t('Paid', 'المدفوع')
              : j.pay === 'reversed'
                ? t('Reversed amount', 'المبلغ المعكوس')
                : t('Estimated pay', 'الأجر التقديري')}
          </span>
          <Pill tone={paid(j) ? 'good' : j.pay === 'failed' || j.pay === 'reversed' ? 'bad' : 'blue'}>
            {payStage(j, t)}
          </Pill>
        </div>
        <strong className="sh-amount">
          <bdi>{money(payAmount(j))}</bdi>
        </strong>
      </div>
      <Notice
        tone={paid(j) ? 'good' : j.late || j.pay === 'reversed' || j.pay === 'failed' ? 'warn' : 'info'}
        title={
          j.late && !paid(j) && j.pay !== 'reversed' ? t('Payment overdue', 'تأخّر صرف الأجر') : undefined
        }
      >
        {explanation}
      </Notice>
      <section className="tight">
        <strong>{t('How it adds up', 'طريقة احتساب الأجر')}</strong>
        <KV label={t('Hours approved', 'الساعات المعتمدة')} value={<bdi>{j.hours}</bdi>} />
        <KV label={t('Hourly rate', 'أجر الساعة')} value={<bdi>{money(j.rate)}</bdi>} />
        <KV
          label={
            <bdi dir="ltr">
              {j.hours} × {money(j.rate)}
            </bdi>
          }
          value={<bdi>{money(Math.round(j.rate * j.hours))}</bdi>}
        />
        {j.adjustment !== 0 && (
          <KV label={t('Payroll adjustment', 'تسوية الأجر')} value={<bdi>{money(j.adjustment)}</bdi>} />
        )}
        <KV label={t('Timesheet', 'سجل الساعات')} value={<bdi>TS-{j.id.slice(2)}</bdi>} />
      </section>
    </>
  )
}

function shiftHint(j: Work, t: T) {
  return {
    scheduled: t('Clock in when you start work at the branch.', 'سجّلي الحضور عند بدء العمل في الفرع.'),
    working: t(
      'Clock out when your shift ends, then confirm the hours you worked.',
      'سجّلي الانصراف في نهاية الوردية ثم أكّدي ساعات عملكِ.',
    ),
    submitted: t(
      'The employer will check these hours. If something is missing, request a correction.',
      'سيراجع صاحب العمل هذه الساعات. اطلبي تعديلها في حال وجود خطأ.',
    ),
    correction: t(
      'Operations will review your correction before the employer approves your hours.',
      'سيراجع فريق العمليات طلب التعديل قبل اعتماد الساعات من صاحب العمل.',
    ),
    approved: t(
      'Your employer approved the hours. Operations will verify them for payroll.',
      'اعتمد صاحب العمل الساعات. سيتحقّق منها فريق العمليات قبل إحالتها للرواتب.',
    ),
    verified: t(
      'Your verified hours are available to payroll. Check Earnings for the latest payment status.',
      'وصلت الساعات إلى فريق الرواتب. تابعي حالة الدفعة في «أجوري».',
    ),
    absent: t(
      'This shift was marked absent. You can appeal if you were at work.',
      'سُجّل غيابكِ في هذه الوردية. يمكنكِ الاعتراض إذا كنتِ حاضرة.',
    ),
  }[j.shift]
}
type Edit = 'submit' | 'correct' | 'appeal'
export function ShiftDetail({ job: j }: { job: Work }) {
  const { screen, t, mutate, go, ar, money, data } = useHub()
  const myReport = data.workerExtra?.reports?.[j.id]
  const pay = screen === 'mypay'
  const [edit, setEdit] = useState<Edit>()
  const [reason, setReason] = useState('')
  const [hours, setHours] = useState('')
  const h = workedHours(hours)
  const validHours = Number.isFinite(h)
  const activeCase = j.support === 'open' || j.support === 'escalated'
  const canCorrect = j.shift === 'submitted' && j.pay === 'none'
  const canSubmit = j.shift === 'working'
  const canViewPay = j.shift === 'approved' || j.shift === 'verified'
  const operation =
    edit === 'appeal'
      ? pay
        ? t('Payment query', 'استفسار عن الأجر')
        : j.shift === 'absent'
          ? t('Attendance appeal', 'اعتراض على الغياب')
          : t('Hours appeal', 'اعتراض على الساعات')
      : edit === 'submit'
        ? t('Submit hours', 'إرسال الساعات')
        : t('Request correction', 'طلب تعديل')
  const ready =
    edit === 'appeal'
      ? !!reason.trim() && !activeCase
      : validHours && (edit === 'submit' ? canSubmit : canCorrect && h !== j.hours && !!reason.trim())
  function begin(action: Edit) {
    const initial = j.hours || period(j)
    setHours(Number.isInteger(initial * 4) ? String(initial) : '')
    setReason('')
    setEdit(action)
  }
  function save() {
    if (!edit || !ready) return
    const receipt =
      edit === 'appeal'
        ? t('Support case opened', 'فُتح بلاغ للدعم')
        : edit === 'submit'
          ? t('Hours submitted', 'أُرسلت الساعات')
          : t('Correction requested', 'طُلب تعديل الساعات')
    if (
      mutate(receipt + ' · ' + j.id, (d) => {
        const item = d.jobs.find((w) => w.id === j.id && w.mine && w.stage === 'placed')
        if (!item || item.shift !== j.shift) return
        if (edit === 'appeal') {
          if (item.support === 'open' || item.support === 'escalated') return
          item.support = 'open'
          item.issue = operation + ' · ' + reason.trim()
          const reports = (extras(d).reports ??= {})
          reports[j.id] = item.issue
        } else if (edit === 'submit' && item.shift === 'working') {
          item.hours = h
          item.shift = 'submitted'
        } else if (edit === 'correct' && item.shift === 'submitted' && item.pay === 'none') {
          item.requestedHours = h
          item.reason = reason.trim()
          item.shift = 'correction'
        } else return
        d.active = item.id
      })
    )
      setEdit(undefined)
  }
  const clockIn = () =>
    mutate(t('Clocked in', 'سُجّل الحضور') + ' · ' + j.id, (d) => {
      const item = d.jobs.find(
        (w) => w.id === j.id && w.mine && w.stage === 'placed' && w.shift === 'scheduled',
      )
      if (item) {
        item.shift = 'working'
        d.active = item.id
      }
    })
  const actions = pay ? (
    <Button variant="secondary" onClick={() => go('shifts', j.id)}>
      {t('View timesheet', 'عرض سجل الساعات')}
    </Button>
  ) : j.shift === 'scheduled' ? (
    <Button onClick={clockIn}>
      <LogIn size={16} />
      {t('Clock in', 'تسجيل الحضور')}
    </Button>
  ) : canSubmit ? (
    <Button onClick={() => begin('submit')}>
      <LogOut size={16} />
      {t('Clock out', 'تسجيل الانصراف')}
    </Button>
  ) : canCorrect ? (
    <Button onClick={() => begin('correct')}>{t('Correct hours', 'تعديل الساعات')}</Button>
  ) : canViewPay ? (
    <Button onClick={() => go('mypay', j.id)}>{t('View pay', 'تفاصيل الأجر')}</Button>
  ) : null
  const issueAction = pay
    ? t('Ask about pay', 'استفسار عن الأجر')
    : j.shift === 'absent'
      ? t('Appeal absence', 'اعتراض على الغياب')
      : t('Appeal hours', 'اعتراض على الساعات')
  return (
    <Inspector title={t(j.title, j.titleAr)} sub={j.id} actions={actions}>
      <div className="line">
        <Logo n={j.org} />
        <div>
          <strong>
            <bdi>{t(j.company, j.companyAr)}</bdi>
          </strong>
          <div className="small muted">
            <bdi>{t(j.location, j.locationAr)}</bdi> · <bdi>{dateLabel(j, ar)}</bdi>
          </div>
        </div>
      </div>
      {pay ? (
        <PayDetails job={j} />
      ) : (
        <>
          <div className="sh-summary">
            <div className="between">
              <span className="line">
                <Clock3 size={16} />
                {t('Shift · Kuwait', 'الوردية · توقيت الكويت')}
              </span>
              <Pill
                tone={
                  j.shift === 'absent'
                    ? 'bad'
                    : j.shift === 'correction'
                      ? 'warn'
                      : canViewPay
                        ? 'good'
                        : 'blue'
                }
              >
                {shiftLabel(j, t)}
              </Pill>
            </div>
            <strong className="sh-amount">
              <bdi dir="ltr">
                {j.start} – {j.end}
              </bdi>
            </strong>
            <KV label={t('Hourly rate', 'أجر الساعة')} value={<bdi>{money(j.rate)}</bdi>} />
            {j.hours > 0 && (
              <KV label={t('Recorded hours', 'الساعات المسجّلة')} value={<bdi>{j.hours}</bdi>} />
            )}
            {j.shift === 'correction' && (
              <KV label={t('Requested hours', 'الساعات المطلوبة')} value={<bdi>{j.requestedHours}</bdi>} />
            )}
          </div>
          <Notice
            tone={j.shift === 'absent' || j.shift === 'correction' ? 'warn' : canViewPay ? 'good' : 'info'}
          >
            {shiftHint(j, t)}
          </Notice>
          {j.shift === 'correction' && j.reason && (
            <div className="sh-journal">
              <bdi>{j.reason}</bdi>
            </div>
          )}
        </>
      )}
      {j.support !== 'none' && (
        <div className="tight">
          <KV
            label={t('Support case', 'بلاغ الدعم')}
            value={
              <Pill tone={activeCase ? 'warn' : 'good'}>
                {j.support === 'open'
                  ? t('Open', 'مفتوح')
                  : j.support === 'escalated'
                    ? t('Escalated', 'قيد التصعيد')
                    : t('Resolved', 'تم الحل')}
              </Pill>
            }
          />
          {myReport && (
            <div className="sh-journal">
              <bdi>{myReport}</bdi>
            </div>
          )}
        </div>
      )}
      {!activeCase && (pay || j.shift === 'absent' || canViewPay || j.shift === 'correction') && (
        <Button variant="secondary" onClick={() => begin('appeal')}>
          <CircleHelp size={17} />
          {issueAction}
        </Button>
      )}
      {edit && (
        <Modal
          title={operation}
          onClose={() => setEdit(undefined)}
          actions={
            <>
              <Button variant="secondary" onClick={() => setEdit(undefined)}>
                {t('Cancel', 'إلغاء')}
              </Button>
              <Button disabled={!ready} onClick={save}>
                {edit === 'appeal' ? t('Open support case', 'فتح بلاغ للدعم') : operation}
              </Button>
            </>
          }
        >
          <KV
            label={t('Shift', 'الوردية')}
            value={
              <bdi>
                {j.id} · {dateLabel(j, ar)}
              </bdi>
            }
          />
          {edit !== 'appeal' && (
            <>
              <KV
                label={
                  edit === 'correct'
                    ? t('Original hours', 'الساعات الأصلية')
                    : t('Scheduled hours', 'الساعات المجدولة')
                }
                value={<bdi>{edit === 'correct' ? j.hours : period(j)}</bdi>}
              />
              <div className="sh-hour-control">
                <Button
                  size="icon"
                  variant="secondary"
                  aria-label={t('Subtract 15 minutes', 'خصم ١٥ دقيقة')}
                  disabled={!validHours || h <= 0.25}
                  onClick={() => setHours(String(h - 0.25))}
                >
                  <Minus size={16} />
                </Button>
                <Field label={t('Hours worked', 'ساعات العمل الفعلية')}>
                  <input
                    dir="ltr"
                    inputMode="decimal"
                    value={hours}
                    maxLength={5}
                    onChange={(e) => setHours(e.target.value)}
                  />
                </Field>
                <Button
                  size="icon"
                  variant="secondary"
                  aria-label={t('Add 15 minutes', 'إضافة ١٥ دقيقة')}
                  disabled={!validHours || h >= 24}
                  onClick={() => setHours(String(h + 0.25))}
                >
                  <Plus size={16} />
                </Button>
              </div>
              {!validHours ? (
                <Notice tone="warn">
                  {t(
                    'Use 15-minute steps, from 0.25 to 24 hours.',
                    'أدخلي الوقت بأجزاء ربع ساعة، من ٠٫٢٥ إلى ٢٤ ساعة.',
                  )}
                </Notice>
              ) : edit === 'correct' && h === j.hours ? (
                <p className="small muted">
                  {t('Enter the corrected total hours.', 'أدخلي مجموع ساعات العمل بعد التصحيح.')}
                </p>
              ) : (
                <KV
                  label={t('Estimated pay', 'الأجر التقديري')}
                  value={<bdi>{money(Math.round(h * j.rate))}</bdi>}
                />
              )}
            </>
          )}
          {edit !== 'submit' && (
            <Field
              label={
                edit === 'appeal'
                  ? t('What happened?', 'ما المشكلة؟')
                  : t('Reason for correction', 'سبب التعديل')
              }
            >
              <textarea
                dir="auto"
                rows={3}
                maxLength={220}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
          )}
          <p className="small muted">
            {edit === 'appeal'
              ? t(
                  'Support can see the related shift. Leave out bank and identity numbers.',
                  'يمكن لفريق الدعم الاطلاع على الوردية المعنيّة. لا تضيفي أرقام الحسابات أو البطاقة المدنية.',
                )
              : edit === 'correct'
                ? t(
                    'Operations will review this request. Your original hours stay on file until then.',
                    'تبقى ساعاتك الأصلية مسجّلة إلى أن يراجع فريق العمليات الطلب.',
                  )
                : t(
                    'Submitting ends this shift and sends the hours for employer review.',
                    'عند الإرسال تنتهي الوردية وتُحال الساعات إلى صاحب العمل للمراجعة.',
                  )}
          </p>
        </Modal>
      )}
    </Inspector>
  )
}
