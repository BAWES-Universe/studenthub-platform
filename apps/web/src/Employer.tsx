import { useState } from 'react'
import {
  ArrowUpRight,
  CalendarCheck,
  Clock,
  FilePenLine,
  Plus,
  ShieldCheck,
  Sparkles,
  UserCheck,
} from 'lucide-react'
import { useHub } from './hub'
import { branches, delegateName, orgs, today, type T, type Work } from './model'
import { Avatar, Button, Empty, Inspector, KV, Logo, Notice, Page, Panel, Pill, Row, Tabs } from './ui'
import { EmployerOverview } from './EmployerOverview'
import EmployerRequest from './EmployerRequest'
import { EmployerTime, shiftLabel } from './EmployerTime'
import './employer.css'

export interface EmployerExtra {
  advertised: Record<string, number>
  prepared: Record<string, { by: string; note: string; hours: number }>
  signed: Record<string, string>
}

function requestStatus(j: Work, t: T) {
  if (j.status === 'draft') return <Pill>{t('Draft', 'مسوّدة')}</Pill>
  if (j.status === 'closed') return <Pill>{t('Closed', 'مغلق')}</Pill>
  switch (j.stage) {
    case 'applied':
      return <Pill tone="warn">{t('New applicant', 'متقدّم جديد')}</Pill>
    case 'shortlisted':
      return <Pill tone="blue">{t('Shortlisted', 'مرشّح')}</Pill>
    case 'contacted':
      return <Pill tone="blue">{t('In review', 'قيد المراجعة')}</Pill>
    case 'offered':
      return <Pill tone="blue">{t('Offer pending', 'بانتظار الردّ')}</Pill>
    case 'placed':
      return j.shift === 'absent' ? (
        <Pill tone="bad">{t('No-show', 'غياب')}</Pill>
      ) : (
        <Pill tone="good">{t('Placed', 'تم التعيين')}</Pill>
      )
    case 'withdrawn':
      return <Pill>{t('Withdrawn', 'منسحب')}</Pill>
    case 'rejected':
      return <Pill>{t('Not selected', 'لم يُختر')}</Pill>
    default:
      return <Pill tone="blue">{t('Open', 'مفتوح')}</Pill>
  }
}

function origin(j: Work, t: T) {
  if (j.source === 'agent')
    return (
      <span className="line">
        <Sparkles size={14} />
        {t('Agent draft', 'مسوّدة المساعد')}
      </span>
    )
  if (j.source === 'delegate')
    return (
      <span>
        {t('Delegate', 'المفوّض')} · {t(...delegateName)}
      </span>
    )
  return t('Employer', 'صاحب العمل')
}

function personVisible(j: Work) {
  return j.stage !== 'none' && j.stage !== 'withdrawn' && j.stage !== 'rejected' && j.status !== 'draft'
}

function DateBadge({ date }: { date: string }) {
  const { ar } = useHub()
  const value = new Date(date + 'T12:00:00Z')
  return (
    <time className="emp-calendar" dateTime={date}>
      <span>
        {value.toLocaleDateString(ar ? 'ar-KW-u-nu-latn' : 'en-GB', { month: 'short', timeZone: 'Asia/Kuwait' })}
      </span>
      <bdi>
        {value.toLocaleDateString(ar ? 'ar-KW-u-nu-latn' : 'en-GB', { day: 'numeric', timeZone: 'Asia/Kuwait' })}
      </bdi>
    </time>
  )
}

function Secondary({ j, hiring, clock }: { j: Work; hiring: boolean; clock: boolean }) {
  const { t } = useHub()
  const extra = personVisible(j)
    ? t(j.worker, j.workerAr)
    : j.count === 1
      ? t('1 opening', 'شاغر واحد')
      : t(`${j.count} openings`, `عدد الشواغر ${j.count}`)
  return (
    <span className="emp-meta">
      <bdi>{hiring ? `${j.start} – ${j.end}` : j.date}</bdi>
      <bdi>{hiring ? extra : t(j.title, j.titleAr)}</bdi>
      {!hiring && <bdi>{clock ? `${j.hours.toFixed(2)} ${t('h', 'س')}` : `${j.start} – ${j.end}`}</bdi>}
      {j.status === 'draft' && j.source !== 'employer' && <span>{origin(j, t)}</span>}
    </span>
  )
}

function EmployerDetail({ job, edit }: { job: Work; edit: () => void }) {
  const { role, t, go, screen, mutate, data, money } = useHub()
  const owner = role === 'owner'
  const draft = job.status === 'draft'
  const placed = job.stage === 'placed'
  const inTime = screen === 'time'
  const review = job.stage === 'applied' && !draft && job.status !== 'closed'
  const advert = data.employerExtra?.advertised[job.id]
  function act(action: 'open' | 'shortlist') {
    if (!owner || (action === 'open' ? !draft : !review)) return
    const label =
      action === 'open'
        ? t('Request opened', 'فُتح باب التقديم')
        : t('Applicant shortlisted', 'أُضيف المتقدّم إلى القائمة المختصرة')
    mutate(`${label} · ${job.id}`, (d) => {
      const j = d.jobs.find(
        (entry) => entry.id === job.id && entry.org === d.org && entry.branch === d.branch,
      )
      if (!j) return
      if (action === 'open' && j.status === 'draft') {
        j.status = 'open'
        j.assigned = false
        d.active = j.id
        if (d.employerExtra) delete d.employerExtra.advertised[j.id]
      }
      if (
        action === 'shortlist' &&
        j.stage === 'applied' &&
        (j.status === 'open' || j.status === 'filling')
      ) {
        j.stage = 'shortlisted'
        j.status = 'filling'
      }
    })
  }
  return (
    <Inspector
      title={inTime ? t('Timesheet', 'كشف الدوام') : t(job.title, job.titleAr)}
      sub={`${job.id} · ${t(job.location, job.locationAr)}`}
    >
      <div className="stack">
        <div className="between">
          <div className="line">
            {personVisible(job) ? <Avatar name={t(job.worker, job.workerAr)} /> : <Logo n={job.org} />}
            <div>
              <strong>
                {personVisible(job) ? t(job.worker, job.workerAr) : t(job.company, job.companyAr)}
              </strong>
              <div className="small muted">
                {inTime
                  ? t(job.title, job.titleAr)
                  : placed
                    ? t('Assigned worker', 'عضو الفريق')
                    : personVisible(job)
                      ? t('Applicant', 'المتقدّم')
                      : t(job.location, job.locationAr)}
              </div>
            </div>
          </div>
          {!inTime && requestStatus(job, t)}
        </div>
        <div className="emp-review tight">
          <KV label={t('Shift', 'الوردية')} value={<bdi>{job.date}</bdi>} />
          <KV
            label={t('Kuwait time', 'توقيت الكويت')}
            value={
              <bdi>
                {job.start} – {job.end}
              </bdi>
            }
          />
          {!inTime && (
            <>
              <KV
                label={t('Coverage', 'التغطية')}
                value={
                  <bdi>
                    {placed && job.shift !== 'absent' ? 1 : 0} / {job.count}
                  </bdi>
                }
              />
              <KV label={t('Created by', 'أعدّ الطلب')} value={origin(job, t)} />
              {!draft && (
                <KV
                  label={t('Recruiter', 'مسؤول التوظيف')}
                  value={
                    job.assigned ? t('Assigned', 'تم التكليف') : t('Awaiting assignment', 'بانتظار التكليف')
                  }
                />
              )}
              {draft && advert !== undefined && (
                <KV
                  label={t('Advertised hourly rate', 'الأجر المعلن للساعة')}
                  value={<bdi>{money(advert)}</bdi>}
                />
              )}
            </>
          )}
        </div>
        {inTime ? (
          <EmployerTime job={job} />
        ) : (
          <>
            {draft && (
              <>
                <Notice title={t('Private draft', 'مسوّدة خاصة')}>
                  {owner
                    ? t(
                        'Opening makes the shift visible to candidates.',
                        'تظهر الوردية للمتقدّمين عند فتح الطلب.',
                      )
                    : t(
                        'The company owner can review and open this request.',
                        'يراجع صاحب العمل الطلب ويفتح باب التقديم.',
                      )}
                </Notice>
                <div className="emp-form-buttons">
                  <Button variant="secondary" onClick={edit}>
                    <FilePenLine size={16} />
                    {t('Edit draft', 'تعديل المسوّدة')}
                  </Button>
                  {owner && (
                    <Button onClick={() => act('open')}>
                      {t('Open for applications', 'فتح باب التقديم')}
                      <ArrowUpRight size={16} />
                    </Button>
                  )}
                </div>
              </>
            )}
            {review &&
              (owner ? (
                <>
                  <Notice>
                    {t(
                      'Shortlist this applicant for the recruiter to follow up.',
                      'أضف المتقدّم إلى القائمة المختصرة ليتابع معه مسؤول التوظيف.',
                    )}
                  </Notice>
                  <Button onClick={() => act('shortlist')}>
                    <UserCheck size={16} />
                    {t('Shortlist applicant', 'ترشيح المتقدّم')}
                  </Button>
                </>
              ) : (
                <Notice>
                  {t(
                    'The owner reviews applications for this store.',
                    'صاحب العمل هو من يراجع طلبات التوظيف للفرع.',
                  )}
                </Notice>
              ))}
            {job.stage === 'shortlisted' && (
              <Notice tone="good">
                {t(
                  'Shortlisted. The recruiter can now follow up.',
                  'تم الترشيح. يتولّى مسؤول التوظيف المتابعة.',
                )}
              </Notice>
            )}
            {job.stage === 'offered' && (
              <Notice>
                {t('Waiting for the candidate to accept the offer.', 'بانتظار قبول المتقدّم للعرض.')}
              </Notice>
            )}
            {placed && (
              <>
                <KV label={t('Attendance', 'الحضور')} value={shiftLabel(job, t)} />
                {job.shift === 'absent' ? (
                  <Notice tone="warn">
                    {t('Operations handles replacement coverage.', 'يتولّى فريق العمليات تأمين البديل.')}
                  </Notice>
                ) : ['scheduled', 'working'].includes(job.shift) ? (
                  <Notice>
                    {t(
                      'The timesheet becomes available after the worker submits hours.',
                      'يظهر كشف الدوام بعد أن يقدّم الموظف ساعاته.',
                    )}
                  </Notice>
                ) : (
                  <Button onClick={() => go('time', job.id)}>
                    <Clock size={16} />
                    {t('View timesheet', 'عرض كشف الدوام')}
                  </Button>
                )}
              </>
            )}
            <section className="tight">
              <h3 className="kicker">{t('Duties', 'المهام')}</h3>
              <p dir="auto" className="muted">
                {t(job.description, job.descriptionAr)}
              </p>
            </section>
          </>
        )}
      </div>
    </Inspector>
  )
}

function StoreWorkspace() {
  const { data, screen, role, t, detail, open, close, go } = useHub()
  const [form, setForm] = useState<'new' | 'edit'>()
  const [tab, setTab] = useState('all')
  const [query, setQuery] = useState('')
  const hiring = screen === 'hiring',
    clock = screen === 'time'
  const delegated = role === 'delegate'
  const company = orgs[data.org],
    branch = branches[data.branch]
  if (
    (role !== 'owner' && !delegated) ||
    (delegated && !data.delegateEnabled) ||
    !company ||
    !branch ||
    !['hiring', 'time', 'team'].includes(screen)
  ) {
    return (
      <Notice tone="bad">
        {t('This workspace is unavailable for your account.', 'هذه المساحة غير متاحة لحسابك.')}
      </Notice>
    )
  }
  const scoped = data.jobs.filter((j) => j.org === data.org && j.branch === data.branch)
  const live = scoped.filter((j) => j.status !== 'draft' && j.status !== 'closed' && j.date >= today)
  const assigned = scoped.filter((j) => j.stage === 'placed' && j.status !== 'draft')
  const times = assigned.filter((j) => !['scheduled', 'working', 'absent'].includes(j.shift))
  const queue = hiring ? scoped : clock ? times : assigned
  const selected = queue.find((j) => j.id === detail)
  const picks: [string, string, (w: Work) => boolean][] = hiring
    ? [
        ['draft', t('Drafts', 'المسوّدات'), (j) => j.status === 'draft'],
        [
          'applied',
          t('New applicants', 'متقدّمون جدد'),
          (j) => j.stage === 'applied' && j.status !== 'closed',
        ],
        ['placed', t('Placed', 'تعيينات'), (j) => j.stage === 'placed'],
      ]
    : clock
      ? [
          ['submitted', t('Pending', 'بانتظار الاعتماد'), (j) => j.shift === 'submitted'],
          ['correction', t('Corrections', 'التصحيحات'), (j) => j.shift === 'correction'],
          ['approved', t('Approved', 'معتمدة'), (j) => j.shift === 'approved' || j.shift === 'verified'],
        ]
      : [
          ['scheduled', t('Upcoming', 'القادمة'), (j) => j.shift === 'scheduled'],
          ['working', t('On shift', 'على رأس العمل'), (j) => j.shift === 'working'],
          ['absent', t('No-show', 'غياب'), (j) => j.shift === 'absent'],
        ]
  const items = [
    { id: 'all', label: t('All', 'الكل'), count: queue.length },
    ...picks.map(([id, label, test]) => ({ id, label, count: queue.filter(test).length })),
  ]
  const matches = picks.find(([id]) => id === tab)?.[2]
  const records = queue.filter(
    (j) =>
      (!matches || matches(j)) &&
      [j.id, j.title, j.titleAr, j.date, ...(personVisible(j) ? [j.worker, j.workerAr] : [])]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  const pending = times.filter((j) => j.shift === 'submitted')
  const unprepared = pending.filter((j) => data.employerExtra?.prepared[j.id]?.hours !== j.hours)
  const title = hiring
    ? t('Hiring requests', 'طلبات التوظيف')
    : clock
      ? t('Timesheets', 'كشوف الدوام')
      : t('My team', 'فريقي')
  const newRequest = (
    <Button onClick={() => setForm('new')}>
      <Plus size={17} />
      {t('New request', 'طلب جديد')}
    </Button>
  )
  function focusFilter(id: string) {
    if (detail) close()
    setTab(id)
    setQuery('')
  }
  return (
    <Page
      title={title}
      eyebrow={t(company.name, company.ar) + ' · ' + t(branch[0], branch[1])}
      actions={
        hiring ? (
          newRequest
        ) : clock ? (
          <Button variant="secondary" onClick={() => go('team')}>
            <CalendarCheck size={16} />
            {t('View team', 'عرض الفريق')}
          </Button>
        ) : (
          <Button onClick={() => go('time')}>
            <Clock size={16} />
            {t('Timesheets', 'كشوف الدوام')}
          </Button>
        )
      }
    >
      {delegated && (
        <Notice title={t('Delegate access', 'صلاحيات المفوّض')}>
          {t(
            'You can prepare requests and timesheets. Opening, approvals and billing belong to the owner.',
            'يمكنك تجهيز الطلبات وكشوف الدوام. فتح الطلب والاعتماد والفواتير من صلاحيات صاحب العمل.',
          )}
        </Notice>
      )}
      {hiring && (
        <EmployerOverview
          total={live.reduce((n, j) => n + j.count, 0)}
          filled={live.filter((j) => j.stage === 'placed' && j.shift !== 'absent').length}
          draftCount={items[1].count}
          newCount={items[2].count}
          sheetCount={delegated ? unprepared.length : pending.length}
          onFilter={focusFilter}
        />
      )}
      {clock && (
        <div className="emp-time-summary">
          <ShieldCheck size={24} />
          <div className="tight">
            <strong>
              {delegated
                ? t('Prepare for the owner', 'تجهيز لاعتماد صاحب العمل')
                : t('Awaiting your approval', 'بانتظار اعتمادك')}
            </strong>
            <span className="small muted">
              {t('Pending timesheets', 'كشوف معلّقة')} · <bdi className="num">{pending.length}</bdi>
            </span>
          </div>
          <bdi className="emp-hours num">
            {pending.reduce((sum, j) => sum + j.hours, 0).toFixed(2)} {t('h', 'س')}
          </bdi>
        </div>
      )}
      <Panel className="emp-queue">
        <div className="tight">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            aria-label={t('Filter this store', 'تصفية سجلات الفرع')}
            placeholder={t('Search by position, name or ID', 'ابحث بالمسمّى أو الاسم أو الرقم')}
          />
          <Tabs items={items} value={tab} onChange={focusFilter} />
        </div>
        <div className="list">
          {records.map((j) => {
            const name = t(j.worker, j.workerAr)
            const prepared = j.shift === 'submitted' && data.employerExtra?.prepared[j.id]?.hours === j.hours
            return (
              <Row
                key={j.id}
                id={j.id}
                title={
                  <span className="emp-row-heading">
                    <bdi>{hiring ? t(j.title, j.titleAr) : name}</bdi>
                    <bdi className="small muted num">{j.id}</bdi>
                  </span>
                }
                start={hiring ? <DateBadge date={j.date} /> : <Avatar name={name} />}
                sub={<Secondary j={j} hiring={hiring} clock={clock} />}
                end={
                  hiring ? (
                    requestStatus(j, t)
                  ) : clock && prepared ? (
                    <Pill tone="warn">{t('Prepared', 'مجهّز')}</Pill>
                  ) : (
                    shiftLabel(j, t)
                  )
                }
                onClick={() => open(j.id)}
              />
            )
          })}
          {!records.length && (
            <Empty
              title={t('No matching records', 'لا توجد سجلات مطابقة')}
              text={t('Only records from this store appear here.', 'تظهر هنا سجلات هذا الفرع فقط.')}
              action={
                query || tab !== 'all' ? (
                  <Button variant="secondary" onClick={() => focusFilter('all')}>
                    {t('Clear filters', 'مسح عوامل التصفية')}
                  </Button>
                ) : undefined
              }
            />
          )}
        </div>
      </Panel>
      {selected ? (
        <EmployerDetail key={selected.id} job={selected} edit={() => setForm('edit')} />
      ) : (
        detail && (
          <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
            <Notice tone="warn">
              {t('Check the active store or your permissions.', 'تحقّق من الفرع المحدد وصلاحياتك.')}
            </Notice>
          </Inspector>
        )
      )}
      {(form === 'new' || (form === 'edit' && selected?.status === 'draft')) && (
        <EmployerRequest
          existing={form === 'edit' ? selected : undefined}
          onCancel={() => setForm(undefined)}
          onSaved={(id) => {
            setForm(undefined)
            setQuery('')
            setTab('all')
            if (detail !== id) open(id)
          }}
        />
      )}
    </Page>
  )
}

export default function Employer() {
  const { screen, role, data } = useHub()
  return <StoreWorkspace key={`${role}:${data.org}:${data.branch}:${screen}`} />
}
