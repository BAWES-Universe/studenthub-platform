import { useState } from 'react'
import { AlertTriangle, BadgeCheck, Flag, RefreshCw, UserCheck, UserRoundPlus } from 'lucide-react'
import { useHub } from './hub'
import { Button, Field, KV, Modal, Notice } from './ui'
import { type Work } from './model'
import { createCover, permitted, shiftState, type SaveStaff, type StaffItem } from './staffRecords'

type Action = 'absence' | 'replace' | 'restore' | 'correct' | 'decline' | 'verify' | 'cover' | 'recheck'
type Props = { job: Work; record: StaffItem; save: SaveStaff }

export function Assignment({ job, record, save }: Props) {
  const { t } = useHub()
  const enabled = (job.status === 'open' || job.status === 'filling') && job.stage !== 'placed'
  const recruiter = t('Mariam Bader', 'مريم بدر')
  const assign = () => {
    if (!enabled || job.assigned) return
    save({ type: 'change', kind: 'assign' }, recruiter, (j, _, state) => {
      j.assigned = true
      state.away = false
    })
  }
  return (
    <div className="tight">
      <KV
        label={t('Recruiter', 'مسؤول التوظيف')}
        value={
          job.assigned
            ? recruiter
            : record.away
              ? t('Yousef Ali · covering', 'يوسف علي · بديل')
              : t('Unassigned', 'غير مسند')
        }
      />
      {enabled && (
        <>
          {!job.assigned && (
            <Button onClick={assign}>
              <UserCheck size={17} />
              {t('Assign to Mariam', 'إسناد إلى مريم')}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              save(
                { type: 'change', kind: record.urgent ? 'routine' : 'priority' },
                '',
                (_j, _data, state) => {
                  state.urgent = !state.urgent
                },
              )
            }}
          >
            <Flag size={15} />
            {record.urgent ? t('Clear priority', 'إلغاء الأولوية') : t('Mark urgent', 'وضع علامة عاجل')}
          </Button>
        </>
      )}
    </div>
  )
}

export function Operations({ job, record, save }: Props) {
  const { t, go } = useHub()
  const [action, setAction] = useState<Action | null>(null)
  const [reason, setReason] = useState('')
  const [hours, setHours] = useState(String(job.requestedHours || job.hours))
  const label = {
    absence: t('Record no-show', 'تسجيل غياب'),
    replace: t('Request cover', 'طلب بديل'),
    restore: t('Reinstate shift', 'إعادة الوردية'),
    correct: t('Correct hours', 'تعديل الساعات'),
    decline: t('Keep original hours', 'الإبقاء على الساعات الأصلية'),
    verify: t('Verify for finance', 'إحالة للمالية'),
    recheck: t('Recheck hours', 'إعادة مراجعة الساعات'),
    cover: t('Cover recruiter absence', 'تغطية غياب مسؤول التوظيف'),
  }
  const close = () => {
    setAction(null)
    setReason('')
  }
  const explanation = {
    absence: t(
      'This records an absence for this shift. No hours will be sent to finance.',
      'سيُسجّل الغياب لهذه الوردية ولن تُحال ساعات إلى المالية.',
    ),
    replace: t(
      'Open a separate one-person request for the same shift and branch. The absent worker stays on the original record.',
      'سيُفتح طلب منفصل لشخص واحد للوردية والفرع نفسيهما. يبقى سجلّ الغياب محفوظًا.',
    ),
    restore: t(
      'The worker can check in again. Review the attendance record before reinstating.',
      'سيتمكن الموظف من تسجيل الحضور مجددًا. راجع سجلّ الحضور قبل إعادة الوردية.',
    ),
    correct: t(
      'The employer must review these hours before finance receives them.',
      'على صاحب العمل مراجعة هذه الساعات قبل إحالتها إلى المالية.',
    ),
    decline: t(
      'Return the original hours to the employer for review. Record the reason for your decision.',
      'أعد الساعات الأصلية إلى صاحب العمل للمراجعة وسجّل سبب القرار.',
    ),
    verify: t(
      'These approved hours become available for payroll and billing. This action makes no payment.',
      'ستُتاح الساعات المعتمدة لفريقَي الرواتب والفوترة. لن تُصرف أي مبالغ.',
    ),
    recheck: t(
      'Hold verification and return the hours for review. Any correction will need fresh employer approval.',
      'سيُعلّق التحقّق وتُعاد الساعات للمراجعة. يحتاج أي تعديل إلى اعتماد جديد من صاحب العمل.',
    ),
    cover: t(
      'Yousef Ali will handle this request. Mariam will lose access until you assign it back to her.',
      'سيتولّى يوسف علي هذا الطلب. لن تتمكن مريم من فتحه حتى تُعيد إسناده إليها.',
    ),
  }
  const canAct = (kind: Action) => permitted('ops', job, record, { type: 'change', kind })
  const needsReason = action !== 'verify' && action !== 'replace'
  const invalid =
    (needsReason && !reason.trim()) ||
    (action === 'correct' &&
      (!Number.isFinite(+hours) || +hours <= 0 || +hours > 24 || !Number.isInteger(+hours * 4)))
  const submit = () => {
    if (!action || invalid || !canAct(action) || (action !== 'cover' && job.stage !== 'placed')) return
    const trace =
      action === 'correct' || action === 'decline'
        ? job.hours + ' → ' + (action === 'correct' ? +hours : job.hours) + ' · ' + reason
        : reason
    const ok = save({ type: 'change', kind: action }, trace, (j, draft, state) => {
      if (action === 'cover') {
        j.assigned = false
        state.away = true
        state.coveredBy = 'yousef'
      } else if (action === 'absence') {
        j.shift = 'absent'
      } else if (action === 'restore') {
        j.shift = 'scheduled'
      } else if (action === 'replace') {
        createCover(draft, j, state)
      } else if (action === 'recheck') {
        j.shift = 'correction'
        j.reason = reason.trim()
        j.requestedHours = j.hours
      } else if (action === 'verify') {
        j.shift = 'verified'
      } else {
        if (action === 'correct') j.hours = +hours
        j.shift = 'submitted'
        j.reason = reason.trim()
        j.requestedHours = 0
      }
    })
    if (ok) close()
  }
  const placed = job.stage === 'placed'
  return (
    <div className="stack">
      {!placed && (
        <>
          <Assignment job={job} record={record} save={save} />
          {canAct('cover') && (
            <Button variant="secondary" size="sm" onClick={() => setAction('cover')}>
              <RefreshCw size={16} />
              {label.cover}
            </Button>
          )}
        </>
      )}
      {placed && (
        <>
          <div className="tight">
            <KV label={t('Attendance', 'الحضور')} value={shiftState(job, t)} />
            {(job.support === 'open' || job.support === 'escalated') && job.issue && (
              <Notice tone="warn" title={t('Open support case', 'بلاغ دعم مفتوح')}>
                <bdi>{job.issue}</bdi>
              </Notice>
            )}
            {canAct('recheck') && (
              <Button variant="secondary" onClick={() => setAction('recheck')}>
                {label.recheck}
              </Button>
            )}
            {job.shift === 'scheduled' && (
              <Button variant="secondary" onClick={() => setAction('absence')}>
                <AlertTriangle size={16} />
                {label.absence}
              </Button>
            )}
            {job.shift === 'working' && (
              <Notice>
                {t(
                  'The shift is in progress. Hours will appear after checkout.',
                  'الوردية جارية. ستظهر الساعات بعد تسجيل الانصراف.',
                )}
              </Notice>
            )}
            {job.shift === 'absent' &&
              (record.replacement ? (
                <Button variant="secondary" onClick={() => go('operations', record.replacement)}>
                  {t('View cover request', 'عرض طلب البديل')} <bdi>{record.replacement}</bdi>
                </Button>
              ) : (
                <>
                  <Button onClick={() => setAction('replace')}>
                    <UserRoundPlus size={16} />
                    {label.replace}
                  </Button>
                  <Button variant="secondary" onClick={() => setAction('restore')}>
                    {label.restore}
                  </Button>
                </>
              ))}
            {['submitted', 'correction', 'approved', 'verified'].includes(job.shift) && (
              <KV label={t('Recorded hours', 'الساعات المسجّلة')} value={<bdi>{job.hours}</bdi>} />
            )}
            {job.shift === 'correction' && (
              <>
                <KV
                  label={t('Requested hours', 'الساعات المطلوبة')}
                  value={<bdi>{job.requestedHours}</bdi>}
                />
                {job.reason && (
                  <Notice tone="warn">
                    <bdi>{job.reason}</bdi>
                  </Notice>
                )}
                <Button onClick={() => setAction('correct')}>{label.correct}</Button>
                <Button variant="secondary" onClick={() => setAction('decline')}>
                  {label.decline}
                </Button>
              </>
            )}
            {job.shift === 'submitted' && (
              <Notice>
                {t(
                  'Waiting for the employer to approve these hours.',
                  'بانتظار اعتماد الساعات من صاحب العمل.',
                )}
              </Notice>
            )}
            {job.shift === 'approved' && (
              <Button disabled={!canAct('verify')} onClick={() => setAction('verify')}>
                <BadgeCheck size={17} />
                {label.verify}
              </Button>
            )}
            {job.shift === 'verified' && (
              <Notice tone="good">
                {t(
                  'Finance can now prepare the pay run and invoice independently.',
                  'يمكن للمالية الآن إعداد الرواتب والفاتورة كلٌّ على حدة.',
                )}
              </Notice>
            )}
          </div>
        </>
      )}
      {action && (
        <Modal
          title={label[action]}
          onClose={close}
          actions={
            <>
              <Button variant="secondary" onClick={close}>
                {t('Cancel', 'إلغاء')}
              </Button>
              <Button
                variant={action === 'absence' ? 'danger' : 'primary'}
                disabled={invalid}
                onClick={submit}
              >
                {t('Confirm', 'تأكيد')}
              </Button>
            </>
          }
        >
          <div className="stack">
            <Notice tone={action === 'absence' ? 'warn' : 'info'}>{explanation[action]}</Notice>
            {action === 'verify' && (
              <KV label={t('Approved hours', 'الساعات المعتمدة')} value={<bdi>{job.hours}</bdi>} />
            )}
            {action === 'correct' && (
              <>
                <Field label={t('Hours for review', 'الساعات للمراجعة')}>
                  <input
                    type="number"
                    dir="ltr"
                    min="0.25"
                    max="24"
                    inputMode="decimal"
                    step="0.25"
                    value={hours}
                    onChange={(e) => setHours(e.target.value)}
                  />
                </Field>
                <span className="small muted">
                  {t('Use quarter hours, up to 24 hours.', 'أدخل الساعات بأجزاء ربع ساعة، بحد أقصى ٢٤ ساعة.')}
                </span>
              </>
            )}
            {needsReason && (
              <Field label={t('Reason', 'السبب')}>
                <textarea
                  rows={3}
                  dir="auto"
                  maxLength={240}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </Field>
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}
