import { makeJob, type Data, type Work, type Role } from './model'

export type Translate = (en: string, ar: string) => string
export type Channel = 'phone' | 'email' | 'meeting'
export type Outcome = 'reached' | 'missed' | 'followup' | 'declined'
export type Team = 'inbox' | 'mine' | 'operations' | 'finance' | 'accounts'
export type History =
  | { type: 'contact'; channel: Channel; outcome: Outcome }
  | { type: 'case'; owner: Team; change: 'claim' | 'escalate' | 'resolve' | 'reopen' | 'note' }
  | {
      type: 'change'
      kind:
        | 'assign'
        | 'cover'
        | 'priority'
        | 'routine'
        | 'shortlist'
        | 'offer'
        | 'reject'
        | 'interview'
        | 'restore'
        | 'absence'
        | 'replace'
        | 'correct'
        | 'decline'
        | 'verify'
        | 'recheck'
    }
export type LogEntry = History & { at: number; by: string; note: string }
export interface StaffItem {
  urgent?: boolean
  away?: boolean
  coveredBy?: 'yousef'
  interview?: string
  replacement?: string
  owner?: Team
  coveringFor?: string
  nextStep?: string
  history?: LogEntry[]
}
export type StaffExtra = Record<string, StaffItem>

export const card = (data: Data, j: Work): StaffItem => data.staffExtra?.[j.id] ?? {}
export function writeHistory(data: Data, j: Work, by: string, info: History, note = '') {
  const records = (data.staffExtra ??= {})
  const item: StaffItem = (records[j.id] ??= {})
  const history = (item.history ??= [])
  history.unshift({ ...info, by, at: Date.now(), note: note.trim() })
  return item
}

export function contactChannels(t: Translate) {
  return {
    phone: t('Call', 'مكالمة'),
    email: t('Email', 'بريد إلكتروني'),
    meeting: t('In person', 'لقاء مباشر'),
  }
}
export function outcomes(t: Translate) {
  return {
    reached: t('Reached', 'تم التواصل'),
    missed: t('No reply', 'لم يردّ'),
    followup: t('Call back', 'معاودة الاتصال'),
    declined: t('Declined', 'اعتذر عن الفرصة'),
  }
}
export function teams(t: Translate) {
  return {
    inbox: t('Support desk', 'فريق الدعم'),
    mine: t('Assigned to me', 'مسندة إليّ'),
    operations: t('Operations', 'العمليات'),
    finance: t('Payroll', 'الرواتب'),
    accounts: t('Company accounts', 'حسابات الشركات'),
  }
}
export function eventLabel(t: Translate, e: History) {
  if (e.type === 'contact') return contactChannels(t)[e.channel] + ' · ' + outcomes(t)[e.outcome]
  if (e.type === 'case')
    return (
      {
        claim: t('Assigned to support', 'استلمها موظف الدعم'),
        escalate: t('Escalated', 'تصعيد البلاغ'),
        resolve: t('Resolved', 'حُلّ البلاغ'),
        reopen: t('Reopened', 'أُعيد فتح البلاغ'),
        note: t('Internal note', 'ملاحظة داخلية'),
      }[e.change] + (e.change === 'escalate' ? ' · ' + teams(t)[e.owner] : '')
    )
  return {
    assign: t('Recruiter assigned', 'تعيين مسؤول توظيف'),
    cover: t('Reassigned for cover', 'إسناد الطلب للبديل'),
    priority: t('Prioritized', 'رُفعت الأولوية'),
    routine: t('Normal priority', 'أولوية عادية'),
    shortlist: t('Shortlisted', 'أُدرج في القائمة المختصرة'),
    offer: t('Offer prepared', 'تم تجهيز العرض'),
    reject: t('Not selected', 'لم يُختر المتقدّم'),
    interview: t('Interview scheduled', 'تحديد موعد المقابلة'),
    restore: t('Shift reinstated', 'أُعيدت الوردية'),
    absence: t('No-show recorded', 'تسجيل غياب'),
    replace: t('Cover requested', 'طلب بديل'),
    correct: t('Hours corrected', 'تم تعديل الساعات'),
    recheck: t('Opened hours review', 'فتح مراجعة الساعات'),
    decline: t('Original hours kept', 'اعتُمدت الساعات الأصلية'),
    verify: t('Verified for finance', 'تم التحقّق وإحالة الساعات للمالية'),
  }[e.kind]
}
export type Change = (j: Work, draft: Data, item: StaffItem) => void
export type SaveStaff = (event: History, note?: string, change?: Change) => boolean

const shiftDate = { day: 'numeric', month: 'short', timeZone: 'Asia/Kuwait' } as const
const englishDay = new Intl.DateTimeFormat('en-GB', shiftDate)
const arabicDay = new Intl.DateTimeFormat('ar-KW-u-nu-latn', shiftDate)

export function dayOf(date: string, ar: boolean) {
  return (ar ? arabicDay : englishDay).format(new Date(date + 'T00:00:00+03:00'))
}

export function progress(job: Work, t: Translate) {
  return {
    none: t('Open', 'مفتوح'),
    applied: t('New applicant', 'طلب جديد'),
    withdrawn: t('Withdrawn', 'منسحب'),
    shortlisted: t('Shortlisted', 'قائمة مختصرة'),
    contacted: t('Contacted', 'تم التواصل'),
    offered: t('Offer ready', 'العرض جاهز'),
    placed: t('Placed', 'تم التعيين'),
    rejected: t('Not selected', 'لم يتم الاختيار'),
  }[job.stage]
}
export function shiftState(job: Work, t: Translate) {
  return {
    scheduled: t('Scheduled', 'مجدولة'),
    working: t('On shift', 'في الوردية'),
    submitted: t('At employer', 'لدى صاحب العمل'),
    correction: t('Hours disputed', 'اعتراض على الساعات'),
    approved: t('Verify hours', 'للتحقّق'),
    verified: t('Verified', 'تم التحقّق'),
    absent: t('No-show', 'غياب'),
  }[job.shift]
}
export function caseState(job: Work, t: Translate) {
  return {
    none: t('No case', 'بلا بلاغ'),
    open: t('Open', 'مفتوح'),
    escalated: t('Escalated', 'تم التصعيد'),
    resolved: t('Resolved', 'تم الحل'),
  }[job.support]
}

export function createCover(draft: Data, j: Work, state: StaffItem) {
  if (!permitted('ops', j, state, { type: 'change', kind: 'replace' })) return
  // Use a fresh identity. The previous applicant's record and history never carry over.
  const opening: Work = {
    ...makeJob(draft.serial++),
    title: j.title,
    titleAr: j.titleAr,
    company: j.company,
    companyAr: j.companyAr,
    description: j.description,
    descriptionAr: j.descriptionAr,
    org: j.org,
    branch: j.branch,
    location: j.location,
    locationAr: j.locationAr,
    date: j.date,
    start: j.start,
    end: j.end,
    count: 1,
    rate: j.rate,
    billRate: j.billRate,
    assigned: false,
    status: 'open',
    source: 'employer',
    worker: '',
    workerAr: '',
    mine: false,
    shift: 'scheduled',
    stage: 'none',
    hours: 0,
    requestedHours: 0,
    reason: '',
    support: 'none',
    issue: '',
    pay: 'none',
    adjustment: 0,
    late: false,
    invoice: 'none',
    received: 0,
    credit: 0,
    dispute: '',
    overdue: false,
  }
  draft.jobs.unshift(opening)
  draft.active = opening.id
  state.replacement = opening.id
  ;(draft.staffExtra ??= {})[opening.id] = { coveringFor: j.id, urgent: true }
}

// Narrow the fixture before rendering it. Free-text notes stay with the team that took them.
export function projectStaff(item: StaffItem, role: Role): StaffItem {
  if (role === 'support')
    return {
      owner: item.owner,
      nextStep: item.nextStep,
      history: item.history?.filter((e) => e.type === 'case'),
    }
  if (role === 'ops')
    return {
      urgent: item.urgent,
      away: item.away,
      replacement: item.replacement,
      coveringFor: item.coveringFor,
      history: item.history?.filter(
        (e) => e.type === 'change' && !['offer', 'shortlist', 'interview', 'reject'].includes(e.kind),
      ),
    }
  if (role === 'recruiter')
    return {
      urgent: item.urgent,
      away: item.away,
      coveredBy: item.coveredBy,
      interview: item.interview,
      coveringFor: item.coveringFor,
      history: item.history?.filter(
        (e) =>
          e.type === 'contact' ||
          (e.type === 'change' && ['assign', 'offer', 'shortlist', 'interview', 'reject'].includes(e.kind)),
      ),
    }
  return {}
}

export function permitted(role: Role, job: Work, meta: StaffItem, event: History): boolean {
  if (job.status === 'draft') return false
  if (event.type === 'case') {
    if (role !== 'support') return false
    if (event.change === 'reopen') return job.support === 'resolved'
    if (event.change === 'claim') return job.support !== 'resolved'
    return job.support === 'open' || job.support === 'escalated'
  }
  const covering = !job.assigned && meta.away && meta.coveredBy === 'yousef'
  if (role === 'recruiter' && (job.assigned || covering) && job.status !== 'closed') {
    if (!['applied', 'shortlisted', 'contacted'].includes(job.stage)) return false
    if (event.type === 'contact' || event.kind === 'reject') return true
    if (event.kind === 'shortlist') return job.stage === 'applied'
    return (event.kind === 'offer' || event.kind === 'interview') && job.stage !== 'applied'
  }
  if (role !== 'ops' || event.type !== 'change') return false
  if (job.stage !== 'placed') {
    if (job.status === 'closed') return false
    return event.kind === 'assign'
      ? !job.assigned
      : event.kind === 'cover'
        ? job.assigned
        : event.kind === 'priority' || event.kind === 'routine'
  }
  switch (event.kind) {
    case 'absence':
      return job.shift === 'scheduled'
    case 'replace':
    case 'restore':
      return job.shift === 'absent' && !meta.replacement
    case 'correct':
    case 'decline':
      return job.shift === 'correction'
    case 'verify':
      return job.shift === 'approved' && job.hours > 0 && job.hours <= 24
    case 'recheck':
      return job.shift === 'submitted' || job.shift === 'approved'
    default:
      return false
  }
}
