import { useHub } from './hub'
import './loop.css'
import { Button, KV, Notice, Pill } from './ui'
import {
  contractFor,
  contractLabel,
  inviteLabel,
  payModelLabel,
  type Contract,
} from './loop'

export function ContractView({
  contract,
  onSign,
}: {
  contract: Contract
  onSign?: () => void
}) {
  const { t, money, role } = useHub()
  const showWage = role !== 'owner' && role !== 'delegate'
  const amount =
    contract.payModel === 'hourly'
      ? money(contract.workerRate) + t(' / hour', ' / ساعة')
      : money(contract.workerRate)
  const bill =
    contract.payModel === 'hourly'
      ? money(contract.billRate) + t(' / hour', ' / ساعة')
      : money(contract.billRate)
  return (
    <div className="contract-sheet stack">
      <div className="between">
        <strong>
          <bdi>{contract.id}</bdi>
        </strong>
        <Pill tone={contract.status === 'active' || contract.status === 'accepted' ? 'good' : 'blue'}>
          {contractLabel(contract.status, t)}
        </Pill>
      </div>
      <div className="contract-bilingual">
        <div>
          <div className="kicker">EN</div>
          <p>
            {contract.client} · {contract.store}. Pay model {payModelLabel(contract.payModel, (en) => en)}. From{' '}
            <bdi>{contract.start}</bdi> to <bdi>{contract.end}</bdi>.
          </p>
        </div>
        <div dir="rtl">
          <div className="kicker">AR</div>
          <p>
            {contract.clientAr} · {contract.storeAr}. نموذج الأجر {payModelLabel(contract.payModel, (_, ar) => ar)}. من{' '}
            <bdi>{contract.start}</bdi> إلى <bdi>{contract.end}</bdi>.
          </p>
        </div>
      </div>
      {showWage && <KV label={t('Worker rate', 'أجر العامل')} value={<bdi>{amount}</bdi>} />}
      {role !== 'worker' && <KV label={t('Client bill rate', 'سعر فاتورة العميل')} value={<bdi>{bill}</bdi>} />}
      {contract.acceptedAt && (
        <KV label={t('Signed', 'تاريخ التوقيع')} value={<bdi>{contract.acceptedAt}</bdi>} />
      )}
      <Notice>
        {t(
          'Commercial preview only. Binding terms, fees and who may sign are an open decision.',
          'معاينة تجارية فقط. الصيغة الملزمة والرسوم ومن يملك التوقيع ما زالت قرارًا مفتوحًا.',
        )}
      </Notice>
      {onSign && contract.status === 'sent' && (
        <Button onClick={onSign}>{t('Sign contract', 'توقيع العقد')}</Button>
      )}
    </div>
  )
}

export function Thread({ jobId }: { jobId: string }) {
  const { data, t, role, go } = useHub()
  const job = data.jobs.find((j) => j.id === jobId)
  const invite = data.loop.invitations.find((i) => i.jobId === jobId)
  const contract = contractFor(data, jobId)
  const steps: { id: string; label: string; value: string; go?: () => void }[] = [
    {
      id: 'search',
      label: t('Candidate', 'المرشح'),
      value: invite || contract ? t('Selected', 'تم الاختيار') : t('Open', 'مفتوح'),
      go: role === 'recruiter' && (invite || contract) ? () => go('pool', invite?.personId || contract?.personId || '') : undefined,
    },
    {
      id: 'invite',
      label: t('Invitation', 'الدعوة'),
      value: invite ? inviteLabel(invite.status, t) : t('Not sent', 'لم تُرسل'),
      go:
        role === 'worker' && invite
          ? () => go('applications', invite.id)
          : role === 'recruiter' && invite
            ? () => go('pool', invite.id)
            : undefined,
    },
    {
      id: 'contract',
      label: t('Contract', 'العقد'),
      value: contract ? contractLabel(contract.status, t) : t('None', 'لا يوجد'),
      go: contract && role === 'worker' ? () => go('applications', contract.id) : contract && role === 'recruiter' ? () => go('pool', contract.id) : undefined,
    },
    {
      id: 'hours',
      label: t('Hours', 'الساعات'),
      value: job ? job.shift : t('No shift', 'لا وردية'),
      go:
        job && role === 'worker' && job.stage === 'placed'
          ? () => go('shifts', job.id)
          : job && (role === 'payroll' || role === 'approver')
            ? () => go(role === 'approver' ? 'runs' : 'inputs', job.id)
            : undefined,
    },
    {
      id: 'invoice',
      label: t('Invoice', 'الفاتورة'),
      value: job && job.invoice !== 'none' ? job.invoice : t('Not billed', 'غير مفوترة'),
      go: job && (role === 'billing' || role === 'owner') && job.invoice !== 'none' ? () => go(role === 'owner' ? 'invoices' : 'billing', job.id) : undefined,
    },
  ]
  return (
    <ol className="thread" aria-label={t('Placement thread', 'مسار التعيين')}>
      {steps.map((step) => (
        <li key={step.id}>
          {step.go ? (
            <button type="button" onClick={step.go}>
              <span>{step.label}</span>
              <bdi>{step.value}</bdi>
            </button>
          ) : (
            <div>
              <span>{step.label}</span>
              <bdi>{step.value}</bdi>
            </div>
          )}
        </li>
      ))}
    </ol>
  )
}
