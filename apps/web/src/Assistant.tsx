import { Check, FilePenLine, ListChecks, ShieldOff, Sparkles, X } from 'lucide-react'
import { useHub } from './hub'
import { scoped } from './adapter'
import { makeJob, orgs, branches, type Proposal, type Role } from './model'
import { Button, Modal, Notice, Panel, Pill } from './ui'
import { roleNames } from './navigation'
export function Assistant({ dismiss }: { dismiss: () => void }) {
  const { data, role, t, person, mutate, go } = useHub()
  const disabled = data.revoked.includes(role),
    scope = scoped(data, role)
  const employer = role === 'owner' || role === 'delegate'
  const names: Record<Role, string> = {
    owner: t('Draft a weekend staffing request', 'تجهيز مسوّدة طلب توظيف لعطلة الأسبوع'),
    delegate: t('Draft a weekend staffing request', 'تجهيز مسوّدة طلب توظيف لعطلة الأسبوع'),
    worker: t('Collect the best-paying open shifts', 'حفظ الفرص الأعلى أجرًا'),
    recruiter: t('Prioritize active applications', 'ترتيب طلبات التوظيف النشطة'),
    ops: t('Group outstanding corrections', 'تجميع طلبات تعديل الساعات'),
    support: t('Gather unresolved cases', 'جمع التذاكر المفتوحة'),
    admin: t('Prepare an access review', 'تجهيز مراجعة الصلاحيات'),
    payroll: t('Flag pay exceptions', 'تجميع مشكلات الرواتب'),
    approver: t('Collect runs awaiting review', 'تجميع الدفعات بانتظار المراجعة'),
    billing: t('Find overdue invoices', 'حصر الفواتير المتأخرة'),
  }
  const items = () => {
    if (role === 'admin') return ['people']
    return data.jobs
      .filter((j) => {
        switch (role) {
          case 'worker':
            return j.stage === 'none' && !data.workerExtra?.saved?.includes(j.id)
          case 'ops':
            return j.shift === 'correction'
          case 'recruiter':
            return j.stage === 'applied'
          case 'support':
            return j.support === 'open' || j.support === 'escalated'
          case 'billing':
            return j.overdue
          case 'payroll':
            return j.late || !j.bankReady || j.pay === 'failed'
          case 'approver':
            return j.pay === 'prepared'
          default:
            return false
        }
      })
      .sort((a, b) => b.rate - a.rate)
      .slice(0, 3)
      .map((x) => x.id)
  }
  const targets = items()
  const states = {
    proposed: t('Proposed', 'مقترح'),
    approved: t('Approved', 'مُعتمد'),
    executed: t('Executed', 'تم التنفيذ'),
    failed: t('Failed', 'فشل'),
  }
  const team = orgs[data.org],
    store = branches[data.branch]
  const pending = data.proposals.some((p) => ['approved', 'proposed'].includes(p.status))
  function propose() {
    mutate(t('Proposal ready', 'المقترح جاهز'), (d) => {
      d.proposals.unshift({
        id: 'SA-' + (401 + d.proposals.length),
        role,
        actor: person,
        scope,
        subject: names[role],
        result: '',
        status: 'proposed',
        targets,
      })
    })
  }
  function advance(p: Proposal, cancel = false) {
    const stale = !employer && p.targets.some((id) => !targets.includes(id))
    const status = cancel || disabled || stale ? 'failed' : p.status === 'proposed' ? 'approved' : 'executed'
    mutate(states[status], (d) => {
      const record = d.proposals.find((x) => x.id === p.id && x.status === p.status && x.scope === scope)
      if (!record || !['proposed', 'approved'].includes(record.status)) return
      record.status = status
      if (status === 'failed') {
        record.result = cancel
          ? t('Cancelled', 'أُلغي')
          : t('Scope or records changed', 'تغيّرت الصلاحيات أو السجلات')
        return
      }
      if (status !== 'executed') return
      if (employer) {
        const job = {
          ...makeJob(d.serial++),
          org: d.org,
          branch: d.branch,
          company: team.name,
          companyAr: team.ar,
          location: store[0],
          locationAr: store[1],
          date: '2026-12-25',
          status: 'draft' as const,
          source: 'agent' as const,
          agentActor: person,
        }
        d.jobs.unshift(job)
        const extra = (d.employerExtra ??= { advertised: {}, prepared: {}, signed: {} })
        extra.advertised[job.id] = job.rate
        record.result = job.id
      } else {
        if (role === 'worker') {
          const details = (d.workerExtra ??= {})
          details.saved = Array.from(new Set([...(details.saved ?? []), ...p.targets]))
        }
        record.result = t('Review list ready', 'قائمة المراجعة جاهزة')
      }
    })
  }
  function toggle() {
    mutate(disabled ? t('Access restored', 'أُعيد التفويض') : t('Delegation revoked', 'أُلغي التفويض'), (d) => {
      if (disabled) d.revoked = d.revoked.filter((r) => r !== role)
      else {
        d.revoked.push(role)
        d.proposals
          .filter((x) => x.role === role && ['approved', 'proposed'].includes(x.status))
          .forEach((x) => {
            x.status = 'failed'
            x.result = t('Delegation revoked', 'أُلغي التفويض')
          })
      }
    })
  }
  return (
    <Modal title={t('Sadu · Assistant', 'سدو · المساعد')} onClose={dismiss}>
      <div className="between">
        <span className="line">
          <Sparkles size={17} />
          {roleNames(t)[role]}
        </span>
        <Button variant="quiet" size="sm" onClick={toggle}>
          <ShieldOff size={15} />
          {disabled ? t('Allow access', 'السماح') : t('Revoke access', 'إلغاء التفويض')}
        </Button>
      </div>
      {disabled ? (
        <Notice tone="warn">
          {t('Access is off. You can still work manually.', 'أُلغي التفويض. يمكنك متابعة عملك بنفسك.')}
        </Notice>
      ) : (
        <Panel title={names[role]}>
          <div className="tight">
            <p>
              {employer
                ? t(
                    'Prepare one draft for two baristas on 25 Dec. Only the owner can open it.',
                    'تجهيز مسوّدة لتوظيف اثنين من الباريستا في ٢٥ ديسمبر. فتحها من صلاحيات صاحب العمل فقط.',
                  )
                : role === 'worker'
                  ? t(
                      'Save up to three opportunities. No applications will be made.',
                      'حفظ ثلاث فرص كحد أقصى دون التقديم عليها.',
                    )
                  : t(
                      'Make a private review list. No record edits, approvals or exports.',
                      'إعداد قائمة مراجعة خاصة دون تعديل أو اعتماد أو تصدير.',
                    )}
            </p>
            <strong>
              {employer
                ? t(team.name, team.ar) + ' · ' + t(store[0], store[1])
                : role === 'admin'
                  ? t('People and roles', 'الأشخاص والأدوار')
                  : targets.join(' · ') || t('Nothing outstanding', 'لا عناصر معلّقة')}
            </strong>
            <Button onClick={propose} disabled={pending || (!employer && !targets.length)}>
              <FilePenLine />
              {t('Prepare proposal', 'إعداد مقترح')}
            </Button>
          </div>
        </Panel>
      )}
      {data.proposals.map((p) => (
        <Panel
          key={p.id}
          title={<bdi>{p.id}</bdi>}
          action={
            <Pill
              tone={
                p.status === 'failed'
                  ? 'bad'
                  : p.status === 'proposed'
                    ? 'warn'
                    : p.status === 'approved'
                      ? 'blue'
                      : 'good'
              }
            >
              {states[p.status]}
            </Pill>
          }
        >
          <div className="tight">
            <strong>{names[p.role]}</strong>
            <div className="muted small">
              {t('Sadu on behalf of ', 'سدو نيابة عن ')}
              {p.actor}
            </div>
            {p.targets.length > 0 && (
              <div className="line">
                {p.targets.map((id) => (
                  <Button
                    variant="secondary"
                    size="sm"
                    key={id}
                    onClick={() => {
                      dismiss()
                      if (role === 'admin') go('people')
                      else
                        go(
                          (
                            {
                              ops: 'corrections',
                              billing: 'billing',
                              support: 'cases',
                              worker: 'discover',
                              recruiter: 'requests',
                              payroll: 'inputs',
                              approver: 'runs',
                            } as Partial<Record<Role, string>>
                          )[role]!,
                          id,
                        )
                    }}
                  >
                    {id === 'people' ? t('People', 'الأشخاص') : id}
                  </Button>
                ))}
              </div>
            )}
            {p.status === 'executed' && employer ? (
              <Button
                variant="secondary"
                onClick={() => {
                  dismiss()
                  go('hiring', p.result)
                }}
              >
                {t('Inspect draft', 'مراجعة المسوّدة')} · {p.result}
              </Button>
            ) : (
              p.result && <span>{p.result}</span>
            )}
            {['approved', 'proposed'].includes(p.status) && (
              <div className="line">
                <Button onClick={() => advance(p)}>
                  {p.status === 'approved' ? <ListChecks /> : <Check />}
                  {p.status === 'approved'
                    ? t('Run approved action', 'تنفيذ الإجراء المعتمد')
                    : t('Approve proposal', 'اعتماد المقترح')}
                </Button>
                <Button variant="quiet" onClick={() => advance(p, true)}>
                  <X />
                  {t('Cancel', 'إلغاء')}
                </Button>
              </div>
            )}
          </div>
        </Panel>
      ))}
    </Modal>
  )
}
