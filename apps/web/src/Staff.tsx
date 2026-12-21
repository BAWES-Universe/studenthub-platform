import { useState } from 'react'
import {
  ArrowDownWideNarrow,
  ArrowUpRight,
  Bot,
  CalendarClock,
  CheckCheck,
  ChevronRight,
  CircleDot,
  ClipboardCheck,
  Flag,
  Headphones,
  Inbox,
  Layers3,
  PhoneCall,
  ScanSearch,
  Search,
  UsersRound,
  X,
} from 'lucide-react'
import { useHub } from './hub'
import { Avatar, Button, Empty, Inspector, KV, Logo, Notice, Page, Panel, Pill, Row } from './ui'
import { today, type Work } from './model'
import {
  card,
  caseState,
  dayOf,
  eventLabel,
  permitted,
  progress,
  shiftState,
  teams,
  writeHistory,
  type SaveStaff,
} from './staffRecords'
import { Recruitment } from './StaffRecruit'
import { People } from './People'
import { Operations } from './StaffOperations'
import { ownerFor, Service, subject } from './StaffSupport'
import './staff.css'

export type { StaffExtra } from './staffRecords'
const candidateActive = (j: Work) => ['applied', 'shortlisted', 'contacted'].includes(j.stage)
const pending = (j: Work) => j.support === 'escalated' || j.support === 'open'
const due = (j: Work) => j.stage === 'placed' && ['approved', 'correction', 'absent'].includes(j.shift)

function queueScope(j: Work, screen: string) {
  switch (screen) {
    case 'requests':
      return true
    case 'applicants':
      return j.stage !== 'none'
    case 'contacts':
      return candidateActive(j) || j.stage === 'offered'
    case 'operations':
      return true
    case 'attendance':
      return j.stage === 'placed'
    case 'corrections':
      return (
        j.stage === 'placed' &&
        (j.shift === 'correction' || j.shift === 'absent' || pending(j) || Boolean(j.reason))
      )
    case 'cases':
      return j.support !== 'none'
    case 'followup':
      return true
    default:
      return false
  }
}
function StaffPage() {
  const { data, role, screen, detail, open, t, ar } = useHub()
  const [mode, setMode] = useState('all')
  const [query, setQuery] = useState('')
  const [byDate, setByDate] = useState(false)
  const [pinned, setPinned] = useState('')
  const support = role === 'support'
  const recruiter = role === 'recruiter'
  const operations = role === 'ops'
  const byPerson = ['applicants', 'contacts', 'attendance', 'corrections'].includes(screen)
  const allowed = data.jobs.filter(
    (j) => j.status !== 'draft' && (!recruiter || j.assigned) && (recruiter || operations || support),
  )
  const selected = allowed.find((j) => j.id === detail)
  const source = allowed.filter(
    (j) =>
      queueScope(j, screen) ||
      j.id === pinned ||
      (screen === 'contacts' && card(data, j).history?.some((e) => e.type === 'contact')),
  )
  const urgent = (j: Work) => (support ? j.support === 'escalated' : !!card(data, j).urgent)
  const unassigned = (j: Work) =>
    !j.assigned && !card(data, j).away && j.stage !== 'placed' && j.status !== 'closed'
  const backlog = (j: Work) =>
    support
      ? pending(j)
      : recruiter
        ? candidateActive(j) && j.status !== 'closed'
        : (due(j) && !card(data, j).replacement) || unassigned(j)
  const options = support
    ? [
        { id: 'new', label: t('Open', 'مفتوحة'), icon: Inbox, match: (j: Work) => j.support === 'open' },
        {
          id: 'mine',
          label: t('Mine', 'مسندة إليّ'),
          icon: Headphones,
          match: (j: Work) => pending(j) && ownerFor(j, card(data, j)) === 'mine',
        },
        { id: 'routed', label: t('Escalated', 'مُصعّدة'), icon: ArrowUpRight, match: urgent },
      ]
    : recruiter
      ? [
          {
            id: 'new',
            label: t('Review', 'للمراجعة'),
            icon: ScanSearch,
            match: (j: Work) => j.stage === 'applied',
          },
          {
            id: 'contact',
            label: t('Follow up', 'للمتابعة'),
            icon: PhoneCall,
            match: (j: Work) => ['shortlisted', 'contacted'].includes(j.stage),
          },
          {
            id: 'offer',
            label: t('Offers', 'عروض'),
            icon: ClipboardCheck,
            match: (j: Work) => j.stage === 'offered',
          },
        ]
      : [
          screen === 'operations'
            ? { id: 'assign', label: t('Unassigned', 'غير مسندة'), icon: UsersRound, match: unassigned }
            : {
                id: 'absent',
                label: t('No-shows', 'غياب'),
                icon: Flag,
                match: (j: Work) => j.shift === 'absent',
              },
          {
            id: 'corrections',
            label: t('Corrections', 'تعديلات'),
            icon: CalendarClock,
            match: (j: Work) => j.shift === 'correction',
          },
          {
            id: 'verify',
            label: t('To verify', 'للتحقّق'),
            icon: CheckCheck,
            match: (j: Work) => j.shift === 'approved',
          },
        ]
  const filters = [{ id: 'all', label: t('All', 'الكل'), icon: Layers3, match: () => true }, ...options]
  const current = filters.find((f) => f.id === mode) || filters[0]
  const selector = query.trim().toLocaleLowerCase()
  const listing = source.filter(
    (j) =>
      (current.match(j) || j.id === pinned) &&
      [
        j.id,
        j.title,
        j.titleAr,
        j.company,
        j.companyAr,
        j.location,
        j.locationAr,
        j.worker,
        j.workerAr,
        support ? subject(j, t) : '',
        support ? j.id.replace('R-', 'C-') : '',
      ]
        .join(' ')
        .toLocaleLowerCase()
        .includes(selector),
  )
  // Stable natural order keeps the selected row in place after an in-panel decision.
  if (byDate) listing.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start))
  else listing.sort((a, b) => Number(b.id === data.active) - Number(a.id === data.active))
  const title = {
    requests: t('My requests', 'الطلبات المسندة'),
    applicants: t('Applicants', 'المتقدّمون'),
    contacts: t('Contact log', 'سجلّ التواصل'),
    operations: t('Coverage desk', 'تغطية الشواغر'),
    attendance: t('Shift review', 'مراجعة الورديات'),
    corrections: t('Corrections & appeals', 'التعديلات والاعتراضات'),
    cases: t('Support inbox', 'بلاغات الدعم'),
    followup: t('Account follow-up', 'متابعة الحسابات'),
  }[screen]
  const focus = listing.find((j) => urgent(j) && backlog(j)) || listing.find(backlog)
  const pick = (j: Work) => {
    setPinned(j.id)
    open(j.id)
  }
  const reset = () => {
    setQuery('')
    setMode('all')
    setPinned('')
  }
  const hint = support
    ? t('Case, company or person', 'بلاغ أو شركة أو اسم')
    : t('Filter by role, company, person or ID', 'بحث بالوظيفة أو الشركة أو الاسم أو الرقم')
  return (
    <Page
      title={title}
      eyebrow={
        support
          ? t('Support', 'الدعم')
          : recruiter
            ? t('Recruitment', 'التوظيف')
            : t('Operations', 'العمليات')
      }
      actions={
        focus && (
          <Button variant="primary" onClick={() => pick(focus)}>
            <CircleDot size={16} />
            {t('Next action', 'الإجراء التالي')}
            <ChevronRight className="flip" size={16} />
          </Button>
        )
      }
    >
      <div className="staff-switch" role="group" aria-label={t('Filter work', 'تصفية المهام')}>
        {filters.map(({ id, match, icon: Icon, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={mode === id}
            onClick={() => {
              setMode(id)
              setPinned('')
            }}
          >
            <Icon size={17} />
            <span>{label}</span>
            <bdi>{source.filter(match).length}</bdi>
          </button>
        ))}
      </div>
      <Panel className="staff-board">
        <div className="staff-toolbar">
          <div className="staff-find">
            <Search size={16} />
            <input
              type="search"
              aria-label={hint}
              placeholder={hint}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setPinned('')
              }}
            />
            {query && (
              <Button
                variant="quiet"
                size="icon"
                aria-label={t('Clear search', 'مسح البحث')}
                onClick={() => setQuery('')}
              >
                <X size={14} />
              </Button>
            )}
          </div>
          <Button size="sm" variant="secondary" onClick={() => setByDate((v) => !v)} aria-pressed={byDate}>
            <ArrowDownWideNarrow size={15} />
            {byDate ? t('Shift date', 'تاريخ الوردية') : t('Recent', 'الأحدث')}
          </Button>
        </div>
        {!listing.length ? (
          <Empty
            title={t('Nothing in this view', 'لا توجد سجلات هنا')}
            text={
              query || mode !== 'all'
                ? t('Try another filter.', 'جرّب خيارات بحث أخرى.')
                : t('You’re caught up.', 'لا توجد مهام معلّقة.')
            }
            action={
              query || mode !== 'all' ? (
                <Button variant="secondary" onClick={reset}>
                  {t('Reset filters', 'إعادة ضبط الخيارات')}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="list staff-list">
            {listing.map((j) => {
              const item = card(data, j)
              const name = t(j.worker, j.workerAr)
              const position = t(j.title, j.titleAr)
              const req = t(j.company, j.companyAr)
              const person = byPerson && name
              const isCase = support && j.support !== 'none'
              const titleText = isCase ? subject(j, t) : person || position
              const where = t(j.location, j.locationAr)
              const context = support ? name || where : person ? position : where
              const identifier = isCase ? j.id.replace('R-', 'C-') : j.id
              const label = support
                ? caseState(j, t)
                : operations && j.stage === 'placed'
                  ? shiftState(j, t)
                  : operations && !j.assigned
                    ? item.away
                      ? t('Covering', 'بديل')
                      : t('Assign', 'للإسناد')
                    : progress(j, t)
              const tone =
                urgent(j) || (!support && operations && ['absent', 'correction'].includes(j.shift))
                  ? 'warn'
                  : backlog(j)
                    ? 'blue'
                    : (support ? j.support === 'resolved' : j.stage === 'placed')
                      ? 'good'
                      : 'neutral'
              const age = Math.round((Date.parse(today) - Date.parse(j.date)) / 86_400_000)
              const contextText = support
                ? isCase
                  ? teams(t)[ownerFor(j, item)]
                  : position
                : operations && j.stage === 'placed' && j.hours
                  ? j.hours + t(' h', ' س')
                  : name && !person
                    ? name
                    : j.start + ' – ' + j.end
              return (
                <Row
                  key={j.id}
                  id={j.id}
                  onClick={() => pick(j)}
                  start={person ? <Avatar name={name} /> : <Logo n={j.org} />}
                  title={
                    <span className="staff-title">
                      {urgent(j) && <Flag size={14} aria-label={t('Urgent', 'عاجل')} />}
                      <bdi>{titleText}</bdi>
                    </span>
                  }
                  sub={
                    <>
                      <bdi className="num">{identifier}</bdi> · <bdi>{req}</bdi> · <bdi>{context}</bdi>
                    </>
                  }
                  end={
                    <span className="staff-meta">
                      <span className="staff-summary">
                        <bdi>{contextText}</bdi>
                        <small>
                          <bdi>{dayOf(j.date, ar)}</bdi>
                          {!support && (
                            <bdi className="staff-fill">
                              {' '}
                              · {j.stage === 'placed' ? 1 : 0}/{j.count}
                              {age > 0 ? ` · ${age}${t('d', 'ي')}` : ''}
                            </bdi>
                          )}
                        </small>
                      </span>
                      <Pill tone={tone}>{label}</Pill>
                    </span>
                  }
                />
              )
            })}
          </div>
        )}
      </Panel>
      {detail &&
        (selected ? (
          <StaffInspect key={selected.id} job={selected} />
        ) : (
          <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
            <Notice tone="warn">
              {t(
                'Check your assigned work or ask a lead about this link.',
                'راجع مهامك المسندة أو تحقّق من الرابط مع المسؤول.',
              )}
            </Notice>
          </Inspector>
        ))}
    </Page>
  )
}

function StaffInspect({ job }: { job: Work }) {
  const { t, ar, data, role, person, mutate, money } = useHub()
  const recruiter = role === 'recruiter'
  const support = role === 'support'
  const meta = card(data, job)
  const name = t(job.worker, job.workerAr)
  const history = (meta.history ?? []).filter((e) =>
    support ? e.type === 'case' : e.type !== 'case' && (recruiter || e.type !== 'contact'),
  )
  const save: SaveStaff = (event, note, change) => {
    if (!permitted(role, job, meta, event)) return false
    return mutate(job.id + ' · ' + eventLabel(t, event), (draft) => {
      const j = draft.jobs.find((x) => x.id === job.id)
      if (!j || !permitted(role, j, card(draft, j), event) || j.stage !== job.stage || j.shift !== job.shift)
        return
      const record = writeHistory(draft, j, person, event, note)
      change?.(j, draft, record)
    })
  }
  const at = new Intl.DateTimeFormat(ar ? 'ar-KW-u-nu-latn' : 'en-GB', {
    timeZone: 'Asia/Kuwait',
    hour: '2-digit',
    minute: '2-digit',
  })
  const who = meta.coveringFor
    ? t('Operations · shift cover', 'العمليات · تغطية وردية')
    : job.source === 'agent'
      ? job.agentActor
        ? t('Sadu for ', 'سدو نيابة عن ') + job.agentActor
        : t('Sadu · employer approved', 'سدو · اعتمده صاحب العمل')
      : job.source === 'delegate'
        ? t('Faisal Mansour · delegate', 'فيصل منصور · مفوّض')
        : t('Employer', 'صاحب العمل')
  return (
    <Inspector
      title={<bdi>{t(job.title, job.titleAr)}</bdi>}
      sub={
        <>
          <bdi>{job.id}</bdi> · <bdi>{t(job.company, job.companyAr)}</bdi> · {t(job.location, job.locationAr)}
        </>
      }
    >
      <div className="staff-context">
        {name && (
          <div className="line">
            <Avatar name={name} />
            <strong>
              <bdi>{name}</bdi>
            </strong>
            <Pill tone={job.stage === 'placed' ? 'good' : 'blue'}>{progress(job, t)}</Pill>
          </div>
        )}
        <div className="between small">
          <span className="line">
            <CalendarClock size={15} />
            <bdi>{dayOf(job.date, ar)}</bdi>
          </span>
          <bdi dir="ltr">
            {job.start} – {job.end}
          </bdi>
        </div>
        {recruiter && data.workerExtra?.evidence?.[job.id] && (
          <div className="small">{t('Enrollment letter reference attached', 'أُرفق مرجع شهادة القيد')}</div>
        )}
      </div>
      {recruiter ? (
        <Recruitment job={job} record={meta} save={save} />
      ) : role === 'ops' ? (
        <Operations job={job} record={meta} save={save} />
      ) : (
        <Service job={job} record={meta} save={save} />
      )}
      {!support && (
        <div className="tight">
          {recruiter && <KV label={t('Hourly rate', 'أجر الساعة')} value={<bdi>{money(job.rate)}</bdi>} />}
          <KV label={t('People needed', 'العدد المطلوب')} value={<bdi>{job.count}</bdi>} />
          <KV
            label={t('Requested by', 'مقدّم الطلب')}
            value={
              <span className="staff-origin">
                {job.source === 'agent' && <Bot size={16} />} {who}
              </span>
            }
          />
          {recruiter && (
            <p className="small muted">
              <bdi>{t(job.description, job.descriptionAr)}</bdi>
            </p>
          )}
        </div>
      )}
      {history.length > 0 && (
        <section className="tight">
          <h3>{support ? t('Case history', 'سجلّ البلاغ') : t('Activity', 'سجلّ النشاط')}</h3>
          <ol className="staff-log">
            {history.map((h, i) => (
              <li key={h.at + '-' + i}>
                <strong>{eventLabel(t, h)}</strong>
                {h.note && (
                  <p>
                    <bdi>{h.note}</bdi>
                  </p>
                )}
                <span className="small muted">
                  <bdi>{h.by}</bdi> · <bdi>{at.format(h.at)}</bdi>
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </Inspector>
  )
}

export default function Staff() {
  const { screen, role } = useHub()
  if (screen === 'pool') return <People key={role} />
  return <StaffPage key={role + screen} />
}
