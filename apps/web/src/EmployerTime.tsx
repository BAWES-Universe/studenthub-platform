import { useState } from 'react'
import { Check, Send, Undo2 } from 'lucide-react'
import { useHub } from './hub'
import type { Work, T } from './model'
import { Button, Field, KV, Modal, Notice, Pill } from './ui'

export function shiftLabel(job: Work, t: T) {
  const state = {
    scheduled: t('Scheduled', 'مجدولة'),
    working: t('On shift', 'على رأس العمل'),
    submitted: t('Awaiting approval', 'بانتظار الاعتماد'),
    correction: t('Under review', 'قيد المراجعة'),
    approved: t('Approved', 'معتمدة'),
    verified: t('Verified', 'مدقّقة'),
    absent: t('No-show', 'غياب'),
  }[job.shift]
  return (
    <Pill
      tone={
        job.shift === 'absent'
          ? 'bad'
          : ['working', 'approved', 'verified'].includes(job.shift)
            ? 'good'
            : job.shift === 'scheduled'
              ? 'neutral'
              : 'warn'
      }
    >
      {state}
    </Pill>
  )
}

export function EmployerTime({ job }: { job: Work }) {
  const { data, role, t, mutate, person } = useHub()
  const [next, setNext] = useState<'approve' | 'correct' | 'prepare'>()
  const [message, setMessage] = useState('')
  const [hours, setHours] = useState(String(job.hours))
  const [error, setError] = useState('')
  const approvedBy = data.employerExtra?.signed[job.id]
  const prep = data.employerExtra?.prepared[job.id]
  const owner = role === 'owner'
  const eligible = job.stage === 'placed' && job.shift === 'submitted'
  const activePrep = prep?.hours === job.hours ? prep : undefined
  const approved = job.shift === 'approved' || job.shift === 'verified'
  const pendingCorrection = job.shift === 'correction'
  const hoursText = (n: number) => (
    <bdi className="num">
      {n.toFixed(2)} {t('h', 'س')}
    </bdi>
  )

  function proceed() {
    if (!next || !eligible) return
    if (next === 'prepare' ? role !== 'delegate' || !data.delegateEnabled : !owner) return
    if (
      next === 'correct' &&
      (!Number.isFinite(+hours) ||
        +hours <= 0 ||
        +hours > 24 ||
        +hours === job.hours ||
        !/^\d+(\.\d{1,2})?$/.test(hours.trim()))
    ) {
      setError(
        t(
          'Enter a different number of hours, above 0 and up to 24, with at most two decimals.',
          'أدخل عدد ساعات مختلفًا أكبر من صفر وحتى ٢٤، بمنزلتين عشريتين كحد أقصى.',
        ),
      )
      return
    }
    if (next === 'correct' && !message.trim()) {
      setError(t('Explain what needs correcting.', 'وضّح سبب التصحيح.'))
      return
    }
    const action =
      next === 'approve'
        ? t('Hours approved', 'اعتُمدت الساعات')
        : next === 'correct'
          ? t('Correction requested', 'طُلب تصحيح الساعات')
          : t('Timesheet prepared', 'جُهّز كشف الدوام')
    if (
      mutate(`${action} · ${job.id}`, (d) => {
        const record = d.jobs.find((x) => x.id === job.id && x.org === d.org && x.branch === d.branch)
        if (
          !record ||
          record.shift !== 'submitted' ||
          record.stage !== 'placed' ||
          record.hours !== job.hours ||
          (!owner && !d.delegateEnabled)
        )
          return
        d.employerExtra ??= { advertised: {}, prepared: {}, signed: {} }
        if (next === 'approve') {
          record.shift = 'approved'
          d.employerExtra.signed[job.id] = person
        } else if (next === 'correct') {
          record.shift = 'correction'
          record.reason = message.trim()
          record.requestedHours = +hours
          delete d.employerExtra.prepared[job.id]
        } else {
          d.employerExtra.prepared[job.id] = { by: person, hours: record.hours, note: message.trim() }
        }
      })
    )
      setNext(undefined)
  }
  const actionLabel =
    next === 'correct'
      ? t('Request correction', 'طلب تصحيح')
      : next === 'approve'
        ? t('Confirm approval', 'تأكيد الاعتماد')
        : t('Submit for approval', 'تقديم للاعتماد')
  function prepare(action: 'approve' | 'prepare' | 'correct') {
    setError('')
    setHours(String(job.hours))
    setMessage(action === 'prepare' ? (activePrep?.note ?? '') : '')
    setNext(action)
  }
  return (
    <>
      <div className="tight">
        <KV label={t('Shift status', 'حالة الوردية')} value={shiftLabel(job, t)} />
        {(eligible || pendingCorrection || approved) && (
          <KV
            label={
              approved ? t('Approved hours', 'الساعات المعتمدة') : t('Recorded hours', 'الساعات المسجّلة')
            }
            value={hoursText(job.hours)}
          />
        )}
        {activePrep && (
          <Notice title={t(`Prepared by ${activePrep.by}`, `أعدّه ${activePrep.by}`)}>
            {activePrep.note ||
              t('Hours checked against the store record.', 'تمت مطابقة الساعات مع سجل الفرع.')}
          </Notice>
        )}
        {pendingCorrection && (
          <Notice tone="warn" title={t('With operations', 'لدى فريق العمليات')}>
            {t('Requested hours', 'الساعات المطلوبة')} · {hoursText(job.requestedHours)}
            {job.reason && <p dir="auto">{job.reason}</p>}
          </Notice>
        )}
        {eligible && job.reason && (
          <Notice title={t('Review note', 'ملاحظة المراجعة')}>
            <span dir="auto">{job.reason}</span>
          </Notice>
        )}
        {approved && (
          <Notice
            tone="good"
            title={approvedBy ? t(`Approved by ${approvedBy}`, `اعتمده ${approvedBy}`) : undefined}
          >
            {job.shift === 'approved'
              ? t(
                  'Operations can now verify the approved time.',
                  'أصبح بإمكان فريق العمليات تدقيق الساعات المعتمدة.',
                )
              : t('Operations verified these hours.', 'دقّق فريق العمليات هذه الساعات.')}
          </Notice>
        )}
        {job.shift === 'absent' && (
          <Notice tone="warn">
            {t(
              'No hours to approve. Operations handles cover.',
              'لا توجد ساعات للاعتماد. يتولّى فريق العمليات تأمين البديل.',
            )}
          </Notice>
        )}
        {job.shift === 'working' && (
          <Notice>{t('Hours will appear when the shift ends.', 'تظهر الساعات بعد انتهاء الوردية.')}</Notice>
        )}
        {eligible && (
          <div className="emp-form-buttons">
            {owner ? (
              <Button onClick={() => prepare('approve')}>
                <Check size={16} />
                {t('Approve hours', 'اعتماد الساعات')}
              </Button>
            ) : (
              <Button onClick={() => prepare('prepare')}>
                <Send size={16} />
                {activePrep
                  ? t('Edit timesheet note', 'تعديل ملاحظة الكشف')
                  : t('Prepare timesheet', 'تجهيز كشف الدوام')}
              </Button>
            )}
            {owner && (
              <Button variant="secondary" onClick={() => prepare('correct')}>
                <Undo2 size={16} />
                {t('Request correction', 'طلب تصحيح')}
              </Button>
            )}
          </div>
        )}
      </div>
      {next && eligible && (
        <Modal
          title={
            next === 'correct'
              ? t('Correct the recorded time', 'تصحيح الساعات المسجّلة')
              : next === 'approve'
                ? t('Approve this timesheet?', 'اعتماد كشف الدوام؟')
                : t('Prepare timesheet', 'تجهيز كشف الدوام')
          }
          onClose={() => setNext(undefined)}
          actions={<Button onClick={proceed}>{actionLabel}</Button>}
        >
          <div className="stack">
            <div className="tight">
              <strong>{t(job.worker, job.workerAr)}</strong>
              <span className="muted small">
                <bdi>
                  {job.id} · {job.date}
                </bdi>{' '}
                · {t(job.location, job.locationAr)}
              </span>
              <KV label={t('Recorded hours', 'الساعات المسجّلة')} value={hoursText(job.hours)} />
            </div>
            {next === 'correct' && (
              <Field label={t('Correct hours', 'عدد الساعات الصحيح')}>
                <input
                  type="number"
                  min="0.01"
                  step=".01"
                  max="24"
                  value={hours}
                  onChange={(e) => setHours(e.target.value)}
                />
              </Field>
            )}
            {next !== 'approve' && (
              <Field
                label={
                  next === 'correct'
                    ? t('Reason for correction', 'سبب التصحيح')
                    : t('Note for owner (optional)', 'ملاحظة لصاحب العمل (اختياري)')
                }
              >
                <textarea
                  dir="auto"
                  maxLength={320}
                  rows={3}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                />
              </Field>
            )}
            <Notice>
              {next === 'correct'
                ? t(
                    'Operations will check the correction before you can approve.',
                    'يراجع فريق العمليات التصحيح قبل الاعتماد.',
                  )
                : next === 'approve'
                  ? t(
                      'Confirm the actual hours worked. Operations will verify them next.',
                      'أكّد ساعات العمل الفعلية ليتمكّن فريق العمليات من تدقيقها.',
                    )
                  : t(
                      'Confirm that you checked this entry. Only the owner can approve it.',
                      'أكّد مطابقة الساعات مع سجل الفرع. الاعتماد من صلاحيات صاحب العمل فقط.',
                    )}
            </Notice>
            {error && (
              <div role="alert">
                <Notice tone="bad">{error}</Notice>
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  )
}
