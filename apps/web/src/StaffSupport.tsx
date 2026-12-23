import { useState } from 'react'
import { CheckCheck, CornerUpRight, MessageSquarePlus, RotateCcw, UserRoundCheck } from 'lucide-react'
import { useHub } from './hub'
import { Button, Field, KV, Modal, Notice } from './ui'
import {
  caseState,
  shiftState,
  teams,
  type SaveStaff,
  type StaffItem,
  type Team,
  type Translate,
} from './staffRecords'
import type { Work } from './model'

type Action = 'open' | 'note' | 'escalate' | 'resolve' | 'reopen'
export function subject(job: Work, t: Translate) {
  if (job.issue) return job.issue
  return job.shift === 'correction'
    ? t('Review reported hours', 'مراجعة الساعات المسجّلة')
    : job.shift === 'submitted'
      ? t('Time approval pending', 'بانتظار اعتماد الساعات')
      : job.shift === 'absent'
        ? t('Attendance appeal', 'اعتراض على الغياب')
        : t('Confirm branch details', 'تأكيد بيانات الفرع')
}
export function ownerFor(job: Work, item: StaffItem): Team {
  if (job.support === 'escalated') return item.owner ?? 'operations'
  return item.owner === 'mine' ? 'mine' : 'inbox'
}
export function Service({ job, record, save }: { job: Work; record: StaffItem; save: SaveStaff }) {
  const { person, t } = useHub()
  const [action, setAction] = useState<Action | null>(null)
  const [team, setTeam] = useState<Team>('operations')
  const [note, setNote] = useState('')
  const [nextStep, setNextStep] = useState('')
  const titles = {
    open: t('Start follow-up', 'بدء المتابعة'),
    note: t('Add internal note', 'إضافة ملاحظة داخلية'),
    escalate: t('Escalate', 'تصعيد البلاغ'),
    resolve: t('Resolve case', 'إغلاق البلاغ'),
    reopen: t('Reopen case', 'إعادة فتح البلاغ'),
  }
  const labels = teams(t)
  const owner = ownerFor(job, record)
  const active = job.support === 'open' || job.support === 'escalated'
  const next =
    job.support === 'resolved'
      ? t('No action pending', 'لا توجد إجراءات معلّقة')
      : record.nextStep ||
        (job.support === 'escalated'
          ? t('Check the escalation response', 'متابعة الردّ على التصعيد')
          : owner === 'mine'
            ? t('Review the record and document the outcome', 'راجع السجلّ ودوّن النتيجة')
            : t('Assign an owner', 'تعيين مسؤول للبلاغ'))
  function cancel() {
    setAction(null)
    setNote('')
    setNextStep('')
  }
  function submit() {
    if (!action || !note.trim()) return
    const newOwner = action === 'escalate' ? team : action === 'note' ? owner : 'mine'
    const ok = save(
      { type: 'case', change: action === 'open' ? 'claim' : action, owner: newOwner },
      note,
      (j, _, item) => {
        if (action === 'open') j.issue = note.trim()
        if (action !== 'note')
          j.support = action === 'escalate' ? 'escalated' : action === 'resolve' ? 'resolved' : 'open'
        item.owner = newOwner
        if (action !== 'note' || nextStep.trim()) item.nextStep = nextStep.trim()
      },
    )
    if (ok) cancel()
  }
  return (
    <div className="stack">
      {job.support !== 'none' && (
        <div className="tight">
          <Notice
            tone={job.support === 'escalated' ? 'warn' : job.support === 'resolved' ? 'good' : 'info'}
            title={caseState(job, t)}
          >
            <bdi>{subject(job, t)}</bdi>
          </Notice>
          <KV label={t('Owner', 'المسؤول')} value={<bdi>{owner === 'mine' ? person : labels[owner]}</bdi>} />
          <KV label={t('Next step', 'الخطوة التالية')} value={<bdi>{next}</bdi>} />
          {job.stage === 'placed' && (
            <KV label={t('Shift status', 'حالة الوردية')} value={shiftState(job, t)} />
          )}
        </div>
      )}
      {job.support === 'none' && (
        <Button onClick={() => setAction('open')}>
          <MessageSquarePlus size={16} />
          {titles.open}
        </Button>
      )}
      {active && (
        <>
          {owner !== 'mine' && (
            <Button
              onClick={() =>
                save({ type: 'case', change: 'claim', owner: 'mine' }, '', (j, _, item) => {
                  item.owner = 'mine'
                  j.support = 'open'
                  item.nextStep = ''
                })
              }
            >
              <UserRoundCheck size={16} />
              {t('Assign to me', 'إسناد إليّ')}
            </Button>
          )}
          <div className="line">
            <Button size="sm" variant="secondary" onClick={() => setAction('note')}>
              <MessageSquarePlus size={15} />
              {titles.note}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setTeam(owner === 'operations' ? 'finance' : 'operations')
                setAction('escalate')
              }}
            >
              <CornerUpRight size={15} className="staff-arrow" />
              {titles.escalate}
            </Button>
          </div>
          {owner === 'mine' && (
            <Button variant="success" onClick={() => setAction('resolve')}>
              <CheckCheck size={16} />
              {titles.resolve}
            </Button>
          )}
        </>
      )}
      {job.support === 'resolved' && (
        <Button variant="secondary" onClick={() => setAction('reopen')}>
          <RotateCcw size={16} />
          {titles.reopen}
        </Button>
      )}
      {action && (
        <Modal
          title={titles[action]}
          onClose={cancel}
          actions={
            <>
              <Button variant="secondary" onClick={cancel}>
                {t('Cancel', 'إلغاء')}
              </Button>
              <Button
                onClick={submit}
                disabled={!note.trim() || (action === 'escalate' && (!nextStep.trim() || team === owner))}
              >
                {t('Save', 'حفظ')}
              </Button>
            </>
          }
        >
          <div className="stack">
            {action === 'escalate' && (
              <Field label={t('Route to', 'الفريق المختص')}>
                <select value={team} onChange={(e) => setTeam(e.target.value as Team)}>
                  {(['operations', 'finance', 'accounts'] as const).map((k) => (
                    <option key={k} value={k} disabled={k === owner}>
                      {labels[k]}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field
              label={
                action === 'resolve'
                  ? t('Resolution', 'الحلّ')
                  : action === 'open'
                    ? t('What needs attention?', 'ما الذي يحتاج إلى متابعة؟')
                    : t('Internal note', 'ملاحظة داخلية')
              }
            >
              <textarea
                dir="auto"
                rows={3}
                maxLength={300}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </Field>
            {action !== 'resolve' && (
              <Field
                label={
                  action === 'escalate'
                    ? t('Next step', 'الخطوة التالية')
                    : t('Next step (optional)', 'الخطوة التالية (اختيارية)')
                }
              >
                <input
                  dir="auto"
                  maxLength={120}
                  value={nextStep}
                  onChange={(e) => setNextStep(e.target.value)}
                />
              </Field>
            )}
            {action === 'resolve' && (
              <Notice>
                {t(
                  'Closing this case leaves attendance and payments unchanged.',
                  'إغلاق البلاغ لا يغيّر سجلات الحضور أو الدفعات.',
                )}
              </Notice>
            )}
          </div>
        </Modal>
      )}
    </div>
  )
}
