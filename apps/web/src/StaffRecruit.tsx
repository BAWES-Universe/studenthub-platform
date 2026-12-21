import { useState } from 'react'
import { CalendarClock, Check, ClipboardCheck, Phone, X } from 'lucide-react'
import { useHub } from './hub'
import { Button, Field, KV, Modal, Notice, Pill } from './ui'
import { today, type Work } from './model'
import {
  contactChannels,
  dayOf,
  outcomes,
  type Channel,
  type Outcome,
  type SaveStaff,
  type StaffItem,
} from './staffRecords'

type Action = 'offer' | 'reject' | 'contact' | 'interview'

export function Recruitment({ job, record, save }: { job: Work; record: StaffItem; save: SaveStaff }) {
  const { t, ar, money } = useHub()
  const [action, setAction] = useState<Action | null>(null)
  const [channel, setChannel] = useState<Channel>('phone')
  const [outcome, setOutcome] = useState<Outcome>('reached')
  const [note, setNote] = useState('')
  const [when, setWhen] = useState(today + 'T14:00')
  const candidate = t(job.worker, job.workerAr)
  const active = ['applied', 'shortlisted', 'contacted'].includes(job.stage)
  const closed = job.status === 'closed'
  const outcomesList = outcomes(t)
  const channels = contactChannels(t)
  const title = {
    reject: t('Reject application?', 'رفض طلب التوظيف؟'),
    offer: t('Review offer', 'مراجعة العرض'),
    contact: t('Log a contact attempt', 'تسجيل محاولة تواصل'),
    interview: t('Schedule an interview', 'تحديد موعد مقابلة'),
  }
  const commit = {
    reject: t('Confirm rejection', 'تأكيد الرفض'),
    offer: t('Confirm offer', 'تأكيد العرض'),
    contact: t('Log attempt', 'تسجيل المحاولة'),
    interview: t('Save interview', 'حفظ الموعد'),
  }
  const closeModal = () => {
    setAction(null)
    setNote('')
  }
  const invalid =
    (action === 'reject' && !note.trim()) ||
    (action === 'interview' && (!when || when.slice(0, 10) < today || when.slice(0, 10) > job.date))
  function confirm() {
    if (!active || closed || !job.assigned || invalid || !action) return
    let ok = false
    if (action === 'contact') {
      ok = save({ type: 'contact', channel, outcome }, note, (j) => {
        if (outcome === 'reached' && j.stage === 'shortlisted') j.stage = 'contacted'
      })
    } else if (action === 'interview') {
      ok = save({ type: 'change', kind: 'interview' }, note, (_, __, item) => {
        item.interview = when
      })
    } else if (action === 'reject') {
      ok = save({ type: 'change', kind: 'reject' }, note, (j) => {
        j.stage = 'rejected'
      })
    } else if (job.stage !== 'applied') {
      ok = save({ type: 'change', kind: 'offer' }, '', (j) => {
        j.stage = 'offered'
        j.status = 'filling'
      })
    }
    if (ok) closeModal()
  }
  const latest = record.history?.find((e) => e.type === 'contact')
  const interviewPossible = job.date >= today
  const progress = job.stage === 'placed' ? 3 : job.stage === 'offered' ? 2 : job.stage === 'applied' ? 0 : 1
  const steps = [t('Applied', 'تقديم'), t('Shortlist', 'ترشيح'), t('Offer', 'عرض'), t('Placement', 'تعيين')]
  return (
    <div className="stack">
      {(active || job.stage === 'offered' || job.stage === 'placed') && (
        <div className="staff-path">
          {steps.map((step, i) => (
            <span key={step} aria-current={i === progress ? 'step' : undefined} data-done={i < progress}>
              {i < progress && <Check size={13} />}
              {step}
            </span>
          ))}
        </div>
      )}
      {closed ? (
        <Notice>{t('This request is closed.', 'أُغلق هذا الطلب.')}</Notice>
      ) : job.stage === 'none' ? (
        <Notice>
          {t(
            'Awaiting applications. New applicants will appear here.',
            'بانتظار المتقدّمين. ستظهر طلباتهم هنا.',
          )}
        </Notice>
      ) : active ? (
        <div className="tight">
          {job.stage === 'applied' ? (
            <Button
              onClick={() =>
                save({ type: 'change', kind: 'shortlist' }, '', (j) => {
                  j.stage = 'shortlisted'
                  j.status = 'filling'
                })
              }
            >
              <ClipboardCheck size={17} />
              {t('Shortlist applicant', 'إضافة إلى القائمة المختصرة')}
            </Button>
          ) : (
            <Button onClick={() => setAction('offer')}>
              <Check size={17} />
              {t('Prepare offer', 'إعداد عرض العمل')}
            </Button>
          )}
          <div className="line">
            <Button variant="secondary" size="sm" onClick={() => setAction('contact')}>
              <Phone size={15} />
              {t('Log contact', 'تسجيل تواصل')}
            </Button>
            {job.stage !== 'applied' && interviewPossible && (
              <Button variant="secondary" size="sm" onClick={() => setAction('interview')}>
                <CalendarClock size={15} />
                {t('Interview', 'مقابلة')}
              </Button>
            )}
            <Button variant="quiet" size="sm" onClick={() => setAction('reject')}>
              <X size={15} />
              {t('Reject', 'رفض')}
            </Button>
          </div>
        </div>
      ) : (
        <Notice tone={job.stage === 'placed' ? 'good' : 'info'}>
          {job.stage === 'offered'
            ? t(
                'Waiting for the applicant to accept the offer in StudentHub.',
                'بانتظار قبول المتقدّم للعرض في ستودنت هب.',
              )
            : job.stage === 'placed'
              ? t(
                  'Placement confirmed. Operations can review the shift.',
                  'تأكّد التعيين. يمكن لفريق العمليات متابعة الوردية.',
                )
              : t('This application is no longer active.', 'لم يعد طلب التوظيف نشطًا.')}
        </Notice>
      )}
      {record.interview && active && (
        <KV
          label={t('Interview · Kuwait', 'المقابلة · توقيت الكويت')}
          value={
            <bdi>
              {dayOf(record.interview.slice(0, 10), ar)} · {record.interview.slice(11)}
            </bdi>
          }
        />
      )}
      {latest?.type === 'contact' && (
        <KV
          label={t('Last attempt', 'آخر محاولة')}
          value={
            <Pill tone={latest.outcome === 'reached' ? 'good' : 'warn'}>
              {channels[latest.channel]} · {outcomesList[latest.outcome]}
            </Pill>
          }
        />
      )}
      {action && (
        <Modal
          title={title[action]}
          onClose={closeModal}
          actions={
            <>
              <Button variant="secondary" onClick={closeModal}>
                {t('Cancel', 'إلغاء')}
              </Button>
              <Button
                variant={action === 'reject' ? 'danger' : 'primary'}
                onClick={confirm}
                disabled={invalid}
              >
                {commit[action]}
              </Button>
            </>
          }
        >
          <div className="stack">
            <KV label={t('Applicant', 'المتقدّم')} value={<bdi>{candidate}</bdi>} />
            {action === 'offer' && (
              <>
                <KV label={t('Position', 'الوظيفة')} value={t(job.title, job.titleAr)} />
                <KV
                  label={t('Shift', 'الوردية')}
                  value={
                    <bdi>
                      {dayOf(job.date, ar)} · {job.start} – {job.end}
                    </bdi>
                  }
                />
                <KV label={t('Hourly rate', 'أجر الساعة')} value={<bdi>{money(job.rate)}</bdi>} />
                <Notice>
                  {t(
                    'The applicant can review this offer in StudentHub. Placement starts after acceptance.',
                    'سيظهر العرض للمتقدّم في ستودنت هب. يبدأ التعيين بعد قبول العرض.',
                  )}
                </Notice>
              </>
            )}
            {action === 'contact' && (
              <>
                <Field label={t('Channel', 'الوسيلة')}>
                  <select value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
                    {Object.entries(channels).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t('Outcome', 'النتيجة')}>
                  <select value={outcome} onChange={(e) => setOutcome(e.target.value as Outcome)}>
                    {Object.entries(outcomesList).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Notice>
                  {t(
                    'This records a past attempt. No call or message will be sent.',
                    'هذا سجلّ لمحاولة سابقة. لن يُجري النظام مكالمة أو يرسل رسالة.',
                  )}
                </Notice>
              </>
            )}
            {action === 'interview' && (
              <>
                <Field label={t('Interview time in Kuwait', 'موعد المقابلة بتوقيت الكويت')}>
                  <input
                    type="datetime-local"
                    dir="ltr"
                    min={today + 'T00:00'}
                    max={job.date + 'T23:59'}
                    value={when}
                    onChange={(e) => setWhen(e.target.value)}
                  />
                </Field>
                <p className="small muted">
                  {t(
                    'Internal calendar only. Confirm the time with the applicant separately.',
                    'موعد داخلي فقط. أكّد الموعد مع المتقدّم بشكل منفصل.',
                  )}
                </p>
                {invalid && (
                  <Notice tone="warn">
                    {t(
                      'Choose a date from today through the shift date.',
                      'اختر موعدًا من اليوم وحتى تاريخ الوردية.',
                    )}
                  </Notice>
                )}
              </>
            )}
            {action !== 'offer' && (
              <Field
                label={
                  action === 'reject'
                    ? t('Reason for rejection', 'سبب الرفض')
                    : t('Internal note (optional)', 'ملاحظة داخلية (اختيارية)')
                }
              >
                <textarea
                  rows={3}
                  maxLength={240}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  dir="auto"
                />
              </Field>
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}
