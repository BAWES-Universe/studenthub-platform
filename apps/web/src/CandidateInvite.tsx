import { useEffect, useState } from 'react'
import { useHub } from './hub'
import { Button, Inspector, KV, Modal, Notice, Pill, Row } from './ui'
import { ContractView, Thread } from './contracts'
import {
  acceptInvitation,
  contractLabel,
  declineInvitation,
  inviteLabel,
  markSeen,
  payModelLabel,
  signContract,
} from './loop'

export function WorkerInvites() {
  const { data, t, open, money } = useHub()
  const rows = data.loop.invitations.filter((i) => i.status === 'sent' || i.status === 'seen' || i.status === 'accepted')
  if (!rows.length) return null
  return (
    <div className="list pool-invites">
      {rows.map((row) => (
        <Row
          key={row.id}
          id={row.id}
          title={t('Work invitation', 'دعوة عمل')}
          sub={
            <>
              <bdi>{row.jobId}</bdi> · {payModelLabel(row.payModel, t)} · <bdi>{money(row.workerRate)}</bdi>
            </>
          }
          end={
            <Pill tone={row.status === 'accepted' ? 'good' : 'blue'}>{inviteLabel(row.status, t)}</Pill>
          }
          onClick={() => open(row.id)}
        />
      ))}
    </div>
  )
}

export function WorkerInviteDetail({ id }: { id: string }) {
  const { data, t, mutate, close, money } = useHub()
  const invitation = data.loop.invitations.find((i) => i.id === id)
  const contract = data.loop.contracts.find((c) => c.id === id || (invitation && c.invitationId === invitation.id))
  const [confirm, setConfirm] = useState<'accept' | 'decline' | 'sign' | ''>('')
  useEffect(() => {
    if (!invitation || invitation.status !== 'sent') return
    mutate(t('Invitation seen', 'شُوهدت الدعوة') + ' · ' + invitation.id, (d) => {
      markSeen(d, invitation.id)
    })
  }, [invitation?.id, invitation?.status])
  if (!invitation && !contract) return null
  const jobId = invitation?.jobId || contract?.jobId || ''
  const job = data.jobs.find((j) => j.id === jobId)
  function run() {
    if (!confirm) return
    const message =
      confirm === 'accept'
        ? t('Invitation accepted', 'قُبلت الدعوة')
        : confirm === 'decline'
          ? t('Invitation declined', 'رُفضت الدعوة')
          : t('Contract signed', 'وُقّع العقد')
    const ok = mutate(message + ' · ' + (contract?.id || invitation?.id), (d) => {
      if (confirm === 'accept' && invitation) acceptInvitation(d, invitation.id)
      if (confirm === 'decline' && invitation) declineInvitation(d, invitation.id)
      if (confirm === 'sign' && contract) signContract(d, contract.id)
    })
    if (ok) setConfirm('')
  }
  return (
    <Inspector title={t('Work invitation', 'دعوة عمل')} sub={<bdi>{invitation?.id || contract?.id}</bdi>}>
      <div className="stack">
        {job && (
          <>
            <strong>
              <bdi>{t(job.title, job.titleAr)}</bdi>
            </strong>
            <span className="small muted">
              {t(job.company, job.companyAr)} · {t(job.location, job.locationAr)}
            </span>
            <KV
              label={t('Shift', 'الوردية')}
              value={
                <bdi dir="ltr">
                  {job.date} · {job.start}–{job.end}
                </bdi>
              }
            />
          </>
        )}
        {invitation && (
          <>
            <KV label={t('Status', 'الحالة')} value={inviteLabel(invitation.status, t)} />
            <KV label={t('Pay model', 'نموذج الأجر')} value={payModelLabel(invitation.payModel, t)} />
            <KV label={t('Offered rate', 'الأجر المعروض')} value={<bdi>{money(invitation.workerRate)}</bdi>} />
          </>
        )}
        {invitation && (invitation.status === 'sent' || invitation.status === 'seen') && (
          <div className="line">
            <Button onClick={() => setConfirm('accept')}>{t('Accept invitation', 'قبول الدعوة')}</Button>
            <Button variant="secondary" onClick={() => setConfirm('decline')}>
              {t('Decline', 'رفض')}
            </Button>
          </div>
        )}
        {contract && (
          <>
            <h3>{contractLabel(contract.status, t)}</h3>
            <ContractView contract={contract} onSign={() => setConfirm('sign')} />
          </>
        )}
        {jobId && <Thread jobId={jobId} />}
        <Button variant="quiet" onClick={close}>
          {t('Back', 'رجوع')}
        </Button>
      </div>
      {confirm && (
        <Modal
          title={
            confirm === 'sign'
              ? t('Sign contract', 'توقيع العقد')
              : confirm === 'accept'
                ? t('Accept invitation', 'قبول الدعوة')
                : t('Decline invitation', 'رفض الدعوة')
          }
          onClose={() => setConfirm('')}
          actions={
            <>
              <Button variant="secondary" onClick={() => setConfirm('')}>
                {t('Cancel', 'إلغاء')}
              </Button>
              <Button onClick={run}>{t('Confirm', 'تأكيد')}</Button>
            </>
          }
        >
          <Notice>
            {confirm === 'sign'
              ? t(
                  'This records your acceptance of the commercial preview. It is not a binding legal signature.',
                  'يسجّل هذا موافقتك على المعاينة التجارية. وهو ليس توقيعًا قانونيًا ملزمًا.',
                )
              : confirm === 'accept'
                ? t(
                    'Accepting creates your placement and a contract to sign.',
                    'القبول ينشئ التعيين وعقدًا بانتظار توقيعك.',
                  )
                : t('You can be invited again later.', 'يمكن إرسال دعوة جديدة لاحقًا.')}
          </Notice>
        </Modal>
      )}
    </Inspector>
  )
}
