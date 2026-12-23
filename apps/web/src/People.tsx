import { useMemo, useState } from 'react'
import { useRouter, useRouterState } from '@tanstack/react-router'
import { Send, UserRoundPlus, X } from 'lucide-react'
import { useHub } from './hub'
import { Button, Empty, Field, Inspector, KV, Modal, Page, Panel, Pill, Row } from './ui'
import { ContractView, Thread } from './contracts'
import {
  assignmentLabel,
  availabilityLabel,
  conflicts,
  contractLabel,
  inviteLabel,
  inviteTargets,
  payModelLabel,
  DEMO_REQUEST,
  searchPeople,
  sendInvites,
  withdrawInvitation,
  type PayModel,
  type Person,
  type PoolQuery,
} from './loop'

const filters = [
  'availability',
  'governorate',
  'area',
  'university',
  'nationality',
  'gender',
  'license',
  'skill',
  'assignment',
] as const

function readQuery(search: string): PoolQuery & { view?: string } {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  const query: PoolQuery & { view?: string } = { q: params.get('q') ?? '' }
  for (const key of filters) {
    const value = params.get(key)
    if (value) query[key] = value
  }
  const view = params.get('view')
  if (view) query.view = view
  return query
}

export function People() {
  const hub = useHub()
  const { t, data, detail, open, close, mutate, money } = hub
  const router = useRouter()
  const searchStr = useRouterState({ select: (s) => s.location.searchStr })
  const query = readQuery(searchStr)
  const view = query.view || 'pool'
  const [picked, setPicked] = useState<string[]>([])
  const [inviting, setInviting] = useState(false)
  const [jobId, setJobId] = useState(DEMO_REQUEST)
  const [payModel, setPayModel] = useState<PayModel>('hourly')
  const people = data.loop.people
  const matches = useMemo(() => searchPeople(people, readQuery(searchStr)), [people, searchStr])
  const shortlisted = people.filter((p) => data.loop.shortlist.includes(p.id))
  const visible = view === 'shortlist' ? matches.filter((p) => data.loop.shortlist.includes(p.id)) : matches
  const requests = [...inviteTargets(data)].sort(
    (a, b) => Number(b.id === DEMO_REQUEST) - Number(a.id === DEMO_REQUEST),
  )

  function write(next: PoolQuery & { view?: string }) {
    const params = new URLSearchParams()
    if (next.view && next.view !== 'pool') params.set('view', next.view)
    if (next.q) params.set('q', next.q)
    for (const key of filters) if (next[key]) params.set(key, next[key]!)
    const q = params.toString()
    router.history.replace('/pool' + (q ? '?' + q : ''))
  }
  function setFilter(key: keyof PoolQuery | 'view' | 'q', value: string) {
    write({ ...query, [key]: value })
  }
  const selectedPeople = people.filter((p) => picked.includes(p.id))
  const chosenJob = requests.find((j) => j.id === jobId) ?? requests[0]
  const person = people.find((p) => p.id === detail)
  const invitation = data.loop.invitations.find((i) => i.id === detail)
  const contract = data.loop.contracts.find((c) => c.id === detail)
  const focusPerson = person ?? people.find((p) => p.id === invitation?.personId || p.id === contract?.personId)

  function toggle(id: string) {
    setPicked((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]))
  }
  function shortlist() {
    if (!picked.length) return
    mutate(t('Shortlist updated', 'حُدّثت القائمة المختصرة') + ' · ' + picked.length, (d) => {
      d.loop.shortlist = [...new Set([...d.loop.shortlist, ...picked])]
      for (const id of picked) {
        const row = d.loop.people.find((p) => p.id === id)
        if (row && row.assignment === 'available') row.assignment = 'shortlisted'
      }
    })
  }
  function send() {
    if (!chosenJob || !picked.length) return
    const blocked = picked.some((id) => {
      const row = people.find((p) => p.id === id)
      return !row || conflicts(data, row, chosenJob, t).length > 0
    })
    if (blocked) return
    const ok = mutate(t('Invitations sent', 'أُرسلت الدعوات') + ' · ' + chosenJob.id, (d) => {
      const job = d.jobs.find((j) => j.id === chosenJob.id)
      if (!job) return
      const result = sendInvites(d, picked, job, payModel, t)
      if (!result.sent.length) return
    })
    if (ok) {
      setInviting(false)
      setPicked([])
      write({ ...query, view: 'invites' })
    }
  }
  const labels: Record<string, string> = {
    availability: t('Availability', 'التوفر'),
    governorate: t('Governorate', 'المحافظة'),
    area: t('Area', 'المنطقة'),
    university: t('University', 'الجامعة'),
    nationality: t('Nationality', 'الجنسية'),
    gender: t('Gender', 'الجنس'),
    license: t('Driving licence', 'رخصة القيادة'),
    skill: t('Skill', 'المهارة'),
    assignment: t('Assignment', 'حالة التعيين'),
  }
  function optionLabel(key: keyof PoolQuery, value: string) {
    if (key === 'availability') return availabilityLabel(value as Person['availability'], t)
    if (key === 'assignment') return assignmentLabel(value as Person['assignment'], t)
    if (key === 'gender') return value === 'female' ? t('Female', 'أنثى') : t('Male', 'ذكر')
    if (key === 'license') return value === 'yes' ? t('Yes', 'نعم') : t('No', 'لا')
    if (key === 'skill') {
      const owner = people.find((p) => p.skills.includes(value))
      const index = owner?.skills.indexOf(value) ?? -1
      return t(value, index >= 0 && owner ? owner.skillsAr[index] : value)
    }
    const sample = people.find((p) => p[key as keyof Person] === value)
    if (!sample) return value
    const arKey = (key + 'Ar') as keyof Person
    return t(value, String(sample[arKey] ?? value))
  }

  return (
    <Page
      eyebrow={t('Recruitment', 'التوظيف')}
      title={t('Find people', 'المرشحون')}
      sub={t(
        'Search the candidate pool, shortlist, and invite someone to a request.',
        'ابحث في المرشحين، أضفهم لقائمة مختصرة، وادعُهم إلى طلب.',
      )}
      actions={
        <div className="line">
          <Button variant="secondary" disabled={!picked.length} onClick={shortlist}>
            <UserRoundPlus size={16} />
            {t('Shortlist', 'قائمة مختصرة')}
            {!!picked.length && <bdi>{picked.length}</bdi>}
          </Button>
          <Button disabled={!picked.length} onClick={() => setInviting(true)}>
            <Send size={16} />
            {t('Invite to request', 'دعوة إلى طلب')}
          </Button>
        </div>
      }
    >
      <div className="pool">
        <div className="pool-views" role="tablist">
          {(
            [
              ['pool', t('Pool', 'الجميع'), people.length],
              ['shortlist', t('Shortlist', 'المختصرة'), shortlisted.length],
              ['invites', t('Invitations', 'الدعوات'), data.loop.invitations.length],
              ['contracts', t('Contracts', 'العقود'), data.loop.contracts.length],
            ] as const
          ).map(([id, label, count]) => (
            <button key={id} type="button" aria-pressed={view === id} onClick={() => setFilter('view', id)}>
              {label} <bdi>{count}</bdi>
            </button>
          ))}
        </div>
        {view !== 'invites' && view !== 'contracts' && (
          <>
            <label className="pool-search">
              <input
                type="search"
                value={query.q ?? ''}
                aria-label={t('Search candidates', 'البحث عن مرشح')}
                placeholder={t('Name, skill, university or area', 'الاسم أو المهارة أو الجامعة أو المنطقة')}
                onChange={(e) => setFilter('q', e.target.value)}
              />
            </label>
            <div className="pool-filters">
              {filters.map((key) => {
                const choices =
                  key === 'license'
                    ? ['yes', 'no']
                    : key === 'gender'
                      ? ['female', 'male']
                      : key === 'skill'
                        ? [...new Set(people.flatMap((p) => p.skills))]
                        : [...new Set(people.map((p) => String(p[key])))]
                return (
                  <select
                    key={key}
                    aria-label={labels[key]}
                    value={query[key] ?? ''}
                    onChange={(e) => setFilter(key, e.target.value)}
                  >
                    <option value="">{labels[key]}</option>
                    {choices.map((value) => (
                      <option key={value} value={value}>
                        {optionLabel(key, value)}
                      </option>
                    ))}
                  </select>
                )
              })}
              {filters.some((key) => query[key]) || query.q ? (
                <Button variant="quiet" size="sm" onClick={() => write({ view })}>
                  <X size={14} />
                  {t('Clear', 'مسح')}
                </Button>
              ) : null}
            </div>
          </>
        )}
        <Panel className="pool-board">
          {view === 'invites' ? (
            data.loop.invitations.length ? (
              <div className="list">
                {data.loop.invitations.map((row) => {
                  const who = people.find((p) => p.id === row.personId)
                  return (
                    <Row
                      key={row.id}
                      id={row.id}
                      title={<bdi>{who ? t(who.name, who.nameAr) : row.personId}</bdi>}
                      sub={
                        <>
                          <bdi>{row.id}</bdi> · <bdi>{row.jobId}</bdi> · {payModelLabel(row.payModel, t)}
                        </>
                      }
                      end={<Pill tone={row.status === 'accepted' ? 'good' : row.status === 'declined' ? 'bad' : 'blue'}>{inviteLabel(row.status, t)}</Pill>}
                      onClick={() => open(row.id)}
                    />
                  )
                })}
              </div>
            ) : (
              <Empty title={t('No invitations yet', 'لا توجد دعوات بعد')} />
            )
          ) : view === 'contracts' ? (
            data.loop.contracts.length ? (
              <div className="list">
                {data.loop.contracts.map((row) => {
                  const who = people.find((p) => p.id === row.personId)
                  return (
                    <Row
                      key={row.id}
                      id={row.id}
                      title={<bdi>{who ? t(who.name, who.nameAr) : row.personId}</bdi>}
                      sub={
                        <>
                          <bdi>{row.id}</bdi> · <bdi>{row.jobId}</bdi> · {t(row.client, row.clientAr)}
                        </>
                      }
                      end={<Pill tone={row.status === 'active' ? 'good' : 'blue'}>{contractLabel(row.status, t)}</Pill>}
                      onClick={() => open(row.id)}
                    />
                  )
                })}
              </div>
            ) : (
              <Empty title={t('No contracts yet', 'لا توجد عقود بعد')} />
            )
          ) : visible.length ? (
            <div className="list pool-list">
              {visible.map((row) => (
                <div className="pool-row" key={row.id}>
                  <input
                    type="checkbox"
                    aria-label={t('Select ', 'اختيار ') + t(row.name, row.nameAr)}
                    checked={picked.includes(row.id)}
                    onChange={() => toggle(row.id)}
                  />
                  <Row
                    id={row.id}
                    title={<bdi>{t(row.name, row.nameAr)}</bdi>}
                    sub={
                      <>
                        <bdi>{row.id}</bdi> · {t(row.area, row.areaAr)} · {t(row.university, row.universityAr)}
                      </>
                    }
                    end={
                      <span className="pool-meta">
                        <bdi className="num">{row.completeness}%</bdi>
                        <Pill tone={row.assignment === 'placed' ? 'good' : row.documents === 'missing' ? 'warn' : 'neutral'}>
                          {assignmentLabel(row.assignment, t)}
                        </Pill>
                      </span>
                    }
                    onClick={() => open(row.id)}
                  />
                </div>
              ))}
            </div>
          ) : (
            <Empty
              title={t('No matching people', 'لا يوجد مرشحون مطابقون')}
              action={
                <Button variant="secondary" onClick={() => write({ view: 'pool' })}>
                  {t('Clear filters', 'مسح التصفية')}
                </Button>
              }
            />
          )}
        </Panel>
      </div>
      {detail && !focusPerson && !invitation && !contract && (
        <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
          <Button onClick={close}>{t('Back', 'رجوع')}</Button>
        </Inspector>
      )}
      {focusPerson && !invitation && !contract && (
        <Inspector title={<bdi>{t(focusPerson.name, focusPerson.nameAr)}</bdi>} sub={focusPerson.id}>
          <div className="stack">
            <div className="line">
              <Pill>{availabilityLabel(focusPerson.availability, t)}</Pill>
              <Pill tone={focusPerson.license ? 'good' : 'neutral'}>
                {focusPerson.license ? t('Driving licence', 'رخصة قيادة') : t('No licence', 'بدون رخصة')}
              </Pill>
              <Pill>{focusPerson.gender === 'female' ? t('Female', 'أنثى') : t('Male', 'ذكر')}</Pill>
            </div>
            <KV label={t('Area', 'المنطقة')} value={t(focusPerson.area, focusPerson.areaAr)} />
            <KV label={t('Governorate', 'المحافظة')} value={t(focusPerson.governorate, focusPerson.governorateAr)} />
            <KV label={t('University', 'الجامعة')} value={t(focusPerson.university, focusPerson.universityAr)} />
            <KV label={t('Nationality', 'الجنسية')} value={t(focusPerson.nationality, focusPerson.nationalityAr)} />
            <KV label={t('Skills', 'المهارات')} value={t(focusPerson.skills.join(' · '), focusPerson.skillsAr.join(' · '))} />
            <KV label={t('Profile', 'اكتمال الملف')} value={<bdi>{focusPerson.completeness}%</bdi>} />
            <KV
              label={t('Documents', 'المستندات')}
              value={focusPerson.documents === 'ready' ? t('Enrollment on file', 'إثبات القيد متوفر') : t('Missing', 'ناقص')}
            />
            {data.loop.contracts.find((c) => c.personId === focusPerson.id) && (
              <Thread jobId={data.loop.contracts.find((c) => c.personId === focusPerson.id)!.jobId} />
            )}
          </div>
        </Inspector>
      )}
      {invitation && (
        <Inspector title={inviteLabel(invitation.status, t)} sub={invitation.id}>
          <div className="stack">
            <KV label={t('Candidate', 'المرشح')} value={<bdi>{focusPerson ? t(focusPerson.name, focusPerson.nameAr) : invitation.personId}</bdi>} />
            <KV label={t('Request', 'الطلب')} value={<bdi>{invitation.jobId}</bdi>} />
            <KV label={t('Pay model', 'نموذج الأجر')} value={payModelLabel(invitation.payModel, t)} />
            <KV label={t('Worker rate', 'أجر العامل')} value={<bdi>{money(invitation.workerRate)}</bdi>} />
            {(invitation.status === 'sent' || invitation.status === 'seen') && (
              <Button
                variant="secondary"
                onClick={() =>
                  mutate(t('Invitation withdrawn', 'سُحبت الدعوة') + ' · ' + invitation.id, (d) => {
                    withdrawInvitation(d, invitation.id)
                  })
                }
              >
                {t('Withdraw invitation', 'سحب الدعوة')}
              </Button>
            )}
            <Thread jobId={invitation.jobId} />
          </div>
        </Inspector>
      )}
      {contract && (
        <Inspector title={<bdi>{contract.id}</bdi>} sub={contractLabel(contract.status, t)}>
          <div className="stack">
            <ContractView contract={contract} />
            <Thread jobId={contract.jobId} />
          </div>
        </Inspector>
      )}
      {inviting && (
        <Modal
          title={t('Invite to request', 'دعوة إلى طلب')}
          onClose={() => setInviting(false)}
          actions={
            <>
              <Button variant="secondary" onClick={() => setInviting(false)}>
                {t('Cancel', 'إلغاء')}
              </Button>
              <Button
                disabled={
                  picked.length !== 1 ||
                  !chosenJob ||
                  selectedPeople.some((p) => conflicts(data, p, chosenJob, t).length > 0)
                }
                onClick={send}
              >
                {t('Send invitation', 'إرسال الدعوة')}
              </Button>
            </>
          }
        >
          <div className="stack">
              <p className="small">{selectedPeople.map((p) => t(p.name, p.nameAr)).join(' · ')}</p>
              <Field label={t('Pay model', 'نموذج الأجر')}>
                <select value={payModel} onChange={(e) => setPayModel(e.target.value as PayModel)}>
                  {(['hourly', 'fixed-price', 'monthly-salary'] as const).map((model) => (
                    <option key={model} value={model}>
                      {payModelLabel(model, t)}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="list">
                {requests.slice(0, 8).map((job) => {
                  const notes = selectedPeople.flatMap((p) => conflicts(data, p, job, t))
                  return (
                    <button
                      key={job.id}
                      type="button"
                      className="record"
                      data-request={job.id}
                      aria-pressed={chosenJob?.id === job.id}
                      disabled={notes.length > 0}
                      onClick={() => setJobId(job.id)}
                    >
                      <span className="row-text">
                        <bdi>
                          {job.id} · {t(job.title, job.titleAr)}
                        </bdi>
                        <span className="row-sub">
                          {t(job.company, job.companyAr)} · <bdi dir="ltr">{job.date} · {job.start}–{job.end}</bdi>
                          {notes[0] ? ' · ' + notes[0] : ''}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
        </Modal>
      )}
    </Page>
  )
}
