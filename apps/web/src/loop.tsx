// Synthetic people, invitations and contracts. Legal wording and who may bind
// a contract are intentionally not decided here.
import { currentWorker, today, type Data, type Role, type T, type Work } from './model'

export type Availability = 'active' | 'open' | 'evenings' | 'weekends' | 'unavailable'
export type Gender = 'female' | 'male'
export type Assignment = 'available' | 'shortlisted' | 'invited' | 'placed' | 'inactive'
export type InviteStatus = 'sent' | 'seen' | 'accepted' | 'declined' | 'withdrawn'
export type PayModel = 'hourly' | 'fixed-price' | 'monthly-salary'
export type ContractStatus = 'draft' | 'sent' | 'accepted' | 'active' | 'ended'

export interface Person {
  id: string
  name: string
  nameAr: string
  area: string
  areaAr: string
  governorate: string
  governorateAr: string
  skills: string[]
  skillsAr: string[]
  university: string
  universityAr: string
  nationality: string
  nationalityAr: string
  gender: Gender
  license: boolean
  availability: Availability
  assignment: Assignment
  completeness: number
  documents: 'ready' | 'missing'
}

export interface Invitation {
  id: string
  personId: string
  jobId: string
  status: InviteStatus
  payModel: PayModel
  workerRate: number
  billRate: number
  sentAt: string
  seenAt?: string
  decidedAt?: string
}

export interface Contract {
  id: string
  personId: string
  jobId: string
  invitationId: string
  payModel: PayModel
  workerRate: number
  billRate: number
  start: string
  end: string
  store: string
  storeAr: string
  client: string
  clientAr: string
  status: ContractStatus
  sentAt?: string
  acceptedAt?: string
}

export interface LoopState {
  people: Person[]
  invitations: Invitation[]
  contracts: Contract[]
  shortlist: string[]
  serial: number
}

export interface PoolQuery {
  q?: string
  availability?: string
  governorate?: string
  area?: string
  university?: string
  nationality?: string
  gender?: string
  license?: string
  skill?: string
  assignment?: string
}

export const NOOR_ID = 'P-NOOR'
export const DEMO_REQUEST = 'R-1042'

const areas: [string, string, string, string][] = [
  ['Salmiya', 'السالمية', 'Hawalli', 'حولي'],
  ['Jabriya', 'الجابرية', 'Hawalli', 'حولي'],
  ['Hawally', 'حولي', 'Hawalli', 'حولي'],
  ['Bayan', 'بيان', 'Hawalli', 'حولي'],
  ['Sharq', 'شرق', 'Capital', 'العاصمة'],
  ['Kuwait City', 'مدينة الكويت', 'Capital', 'العاصمة'],
  ['Kaifan', 'كيفان', 'Capital', 'العاصمة'],
  ['Shuwaikh', 'الشويخ', 'Capital', 'العاصمة'],
  ['Fahaheel', 'الفحيحيل', 'Ahmadi', 'الأحمدي'],
  ['Mangaf', 'المنقف', 'Ahmadi', 'الأحمدي'],
  ['Jahra', 'الجهراء', 'Jahra', 'الجهراء'],
  ['Qurain', 'القرين', 'Mubarak Al-Kabeer', 'مبارك الكبير'],
]

const universities: [string, string][] = [
  ['Kuwait University', 'جامعة الكويت'],
  ['AUK', 'الجامعة الأمريكية في الكويت'],
  ['GUST', 'جامعة الخليج للعلوم والتكنولوجيا'],
  ['AOU', 'الجامعة العربية المفتوحة'],
  ['ACK', 'الكلية الأسترالية في الكويت'],
]

const nationalities: [string, string][] = [
  ['Kuwaiti', 'كويتية'],
  ['Egyptian', 'مصرية'],
  ['Jordanian', 'أردنية'],
  ['Lebanese', 'لبنانية'],
  ['Indian', 'هندية'],
  ['Filipino', 'فلبينية'],
]

const skillBook: [string, string][] = [
  ['Barista', 'باريستا'],
  ['Arabic', 'العربية'],
  ['English', 'الإنجليزية'],
  ['Customer service', 'خدمة العملاء'],
  ['POS', 'نقاط البيع'],
  ['Photography', 'التصوير'],
  ['Retail', 'البيع بالتجزئة'],
  ['Events', 'الفعاليات'],
]

const availabilityCycle: Availability[] = ['active', 'open', 'evenings', 'weekends', 'unavailable']

function person(partial: Person): Person {
  return partial
}

export function seedLoop(jobs: Work[]): LoopState {
  const people: Person[] = [
    person({
      id: NOOR_ID,
      name: currentWorker[0],
      nameAr: currentWorker[1],
      area: 'Salmiya',
      areaAr: 'السالمية',
      governorate: 'Hawalli',
      governorateAr: 'حولي',
      skills: ['Barista', 'Arabic', 'English', 'Customer service'],
      skillsAr: ['باريستا', 'العربية', 'الإنجليزية', 'خدمة العملاء'],
      university: 'Kuwait University',
      universityAr: 'جامعة الكويت',
      nationality: 'Kuwaiti',
      nationalityAr: 'كويتية',
      gender: 'female',
      license: false,
      availability: 'active',
      assignment: 'available',
      completeness: 92,
      documents: 'ready',
    }),
  ]
  const first = ['Huda', 'Mariam', 'Fahad', 'Lama', 'Omar', 'Dana', 'Yousef', 'Sara', 'Bader', 'Noura']
  const firstAr = ['هدى', 'مريم', 'فهد', 'لمى', 'عمر', 'دانة', 'يوسف', 'سارة', 'بدر', 'نورة']
  const last = ['Qabazard', 'Al Mutairi', 'Hassan', 'Fernandes', 'Nasser', 'Ibrahim', 'George', 'Khan']
  const lastAr = ['القبازرد', 'المطيري', 'حسن', 'فيرنانديز', 'ناصر', 'إبراهيم', 'جورج', 'خان']
  for (let i = 0; i < 28; i++) {
    const area = areas[i % areas.length]
    const uni = universities[i % universities.length]
    const nation = nationalities[i % nationalities.length]
    const skills = [0, 3, 4].map((shift) => skillBook[(i + shift) % skillBook.length])
    const gender: Gender = i % 3 === 0 ? 'male' : 'female'
    people.push({
      id: 'P-' + (2400 + i),
      name: first[i % first.length] + ' ' + last[i % last.length],
      nameAr: firstAr[i % firstAr.length] + ' ' + lastAr[i % lastAr.length],
      area: area[0],
      areaAr: area[1],
      governorate: area[2],
      governorateAr: area[3],
      skills: skills.map((s) => s[0]),
      skillsAr: skills.map((s) => s[1]),
      university: uni[0],
      universityAr: uni[1],
      nationality: nation[0],
      nationalityAr: nation[1],
      gender,
      license: i % 4 === 0,
      availability: availabilityCycle[i % availabilityCycle.length],
      assignment: i % 11 === 0 ? 'inactive' : 'available',
      completeness: 58 + ((i * 7) % 40),
      documents: i % 9 === 0 ? 'missing' : 'ready',
    })
  }
  const contracts: Contract[] = []
  for (const job of jobs) {
    if (!job.worker || job.stage !== 'placed' || job.invoice === 'none' || job.hours <= 0) continue
    if (contracts.length >= 3) break
    const id = 'P-W-' + job.id.slice(2)
    people.push({
      id,
      name: job.worker,
      nameAr: job.workerAr,
      area: job.location,
      areaAr: job.locationAr,
      governorate: 'Hawalli',
      governorateAr: 'حولي',
      skills: ['Customer service'],
      skillsAr: ['خدمة العملاء'],
      university: 'GUST',
      universityAr: 'جامعة الخليج للعلوم والتكنولوجيا',
      nationality: 'Kuwaiti',
      nationalityAr: 'كويتية',
      gender: 'female',
      license: true,
      availability: 'open',
      assignment: 'placed',
      completeness: 88,
      documents: 'ready',
    })
    contracts.push({
      id: 'CTR-' + job.id.slice(2),
      personId: id,
      jobId: job.id,
      invitationId: '',
      payModel: 'hourly',
      workerRate: job.rate,
      billRate: job.billRate,
      start: job.date,
      end: job.date,
      store: job.location,
      storeAr: job.locationAr,
      client: job.company,
      clientAr: job.companyAr,
      status: 'active',
      sentAt: job.date,
      acceptedAt: job.date,
    })
  }
  return { people, invitations: [], contracts, shortlist: [], serial: 1 }
}

export function searchPeople(people: Person[], query: PoolQuery) {
  const q = (query.q ?? '').trim().toLocaleLowerCase()
  return people.filter((p) => {
    if (query.availability && p.availability !== query.availability) return false
    if (query.governorate && p.governorate !== query.governorate) return false
    if (query.area && p.area !== query.area) return false
    if (query.university && p.university !== query.university) return false
    if (query.nationality && p.nationality !== query.nationality) return false
    if (query.gender && p.gender !== query.gender) return false
    if (query.license === 'yes' && !p.license) return false
    if (query.license === 'no' && p.license) return false
    if (query.skill && !p.skills.includes(query.skill)) return false
    if (query.assignment && p.assignment !== query.assignment) return false
    if (!q) return true
    const hay = [p.id, p.name, p.nameAr, p.area, p.areaAr, p.university, p.universityAr, ...p.skills, ...p.skillsAr]
      .join(' ')
      .toLocaleLowerCase()
    return hay.includes(q)
  })
}

const openInvite = new Set<InviteStatus>(['sent', 'seen', 'accepted'])

function minutes(value: string) {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5))
}

function overlaps(a: Work, b: Work) {
  if (a.date !== b.date) return false
  const a0 = minutes(a.start)
  const a1 = minutes(a.end)
  const b0 = minutes(b.start)
  const b1 = minutes(b.end)
  return a0 < b1 && b0 < a1
}

export function placedWork(data: Data, person: Person) {
  return data.jobs.filter(
    (j) => j.stage === 'placed' && j.shift !== 'absent' && (j.worker === person.name || j.workerAr === person.nameAr),
  )
}

export function conflicts(data: Data, person: Person, job: Work, t: T) {
  const reasons: string[] = []
  if (person.assignment === 'inactive' || person.availability === 'unavailable')
    reasons.push(t('Not available for new work', 'غير متاح لعمل جديد'))
  if (person.documents === 'missing' || (person.id === NOOR_ID && data.document !== 'ready'))
    reasons.push(t('Enrollment document missing', 'إثبات القيد غير متوفر'))
  if (job.status === 'closed' || job.status === 'draft' || job.stage === 'placed')
    reasons.push(t('This request is not open for a placement', 'هذا الطلب غير مفتوح للتعيين'))
  const pending = data.loop.invitations.filter((i) => i.jobId === job.id && openInvite.has(i.status))
  if (pending.some((i) => i.personId === person.id))
    reasons.push(t('Already invited to this request', 'سبق إرسال دعوة لهذا الطلب'))
  if (pending.length > 0)
    reasons.push(t('This request already has an open invitation', 'يوجد دعوة مفتوحة لهذا الطلب'))
  if (placedWork(data, person).some((other) => other.id !== job.id && overlaps(other, job)))
    reasons.push(t('Overlaps another placement', 'تتعارض مع تعيين آخر'))
  return reasons
}

export function inviteTargets(data: Data) {
  return data.jobs.filter((j) => j.status !== 'draft' && j.status !== 'closed' && j.stage !== 'placed')
}

export function sendInvites(draft: Data, personIds: string[], job: Work, payModel: PayModel, t: T) {
  const sent: string[] = []
  const blocked: string[] = []
  for (const id of personIds) {
    const person = draft.loop.people.find((p) => p.id === id)
    if (!person || conflicts(draft, person, job, t).length) {
      blocked.push(id)
      continue
    }
    const invitation: Invitation = {
      id: 'INV-' + draft.loop.serial++,
      personId: id,
      jobId: job.id,
      status: 'sent',
      payModel,
      workerRate: payModel === 'hourly' ? job.rate : job.rate * 8,
      billRate: payModel === 'hourly' ? job.billRate : job.billRate * 8,
      sentAt: today,
    }
    draft.loop.invitations.unshift(invitation)
    person.assignment = 'invited'
    sent.push(invitation.id)
  }
  return { sent, blocked }
}

export function markSeen(draft: Data, id: string) {
  const invitation = draft.loop.invitations.find((i) => i.id === id && i.personId === NOOR_ID)
  if (!invitation || invitation.status !== 'sent') return false
  invitation.status = 'seen'
  invitation.seenAt = today
  return true
}

export function declineInvitation(draft: Data, id: string) {
  const invitation = draft.loop.invitations.find((i) => i.id === id && i.personId === NOOR_ID)
  if (!invitation || (invitation.status !== 'sent' && invitation.status !== 'seen')) return false
  invitation.status = 'declined'
  invitation.decidedAt = today
  const person = draft.loop.people.find((p) => p.id === invitation.personId)
  if (person?.assignment === 'invited') person.assignment = 'available'
  return true
}

export function withdrawInvitation(draft: Data, id: string) {
  const invitation = draft.loop.invitations.find((i) => i.id === id)
  if (!invitation || (invitation.status !== 'sent' && invitation.status !== 'seen')) return false
  invitation.status = 'withdrawn'
  invitation.decidedAt = today
  const person = draft.loop.people.find((p) => p.id === invitation.personId)
  if (person?.assignment === 'invited') person.assignment = 'available'
  return true
}

export function acceptingInvite(data: Data, job: Work) {
  return data.loop.invitations.some(
    (i) => i.jobId === job.id && i.personId === NOOR_ID && (i.status === 'sent' || i.status === 'seen'),
  )
}

export function acceptInvitation(draft: Data, id: string) {
  const invitation = draft.loop.invitations.find((i) => i.id === id && i.personId === NOOR_ID)
  const person = draft.loop.people.find((p) => p.id === NOOR_ID)
  const job = invitation && draft.jobs.find((j) => j.id === invitation.jobId)
  if (!invitation || !person || !job) return false
  if (invitation.status !== 'sent' && invitation.status !== 'seen') return false
  if (job.stage === 'placed' || job.status === 'closed' || job.status === 'draft') return false
  invitation.status = 'accepted'
  invitation.decidedAt = today
  job.mine = true
  job.stage = 'placed'
  job.status = 'filling'
  job.shift = 'scheduled'
  job.worker = person.name
  job.workerAr = person.nameAr
  person.assignment = 'placed'
  draft.active = job.id
  draft.loop.contracts.unshift({
    id: 'CTR-' + job.id.slice(2),
    personId: person.id,
    jobId: job.id,
    invitationId: invitation.id,
    payModel: invitation.payModel,
    workerRate: invitation.workerRate,
    billRate: invitation.billRate,
    start: job.date,
    end: job.date,
    store: job.location,
    storeAr: job.locationAr,
    client: job.company,
    clientAr: job.companyAr,
    status: 'sent',
    sentAt: today,
  })
  return true
}

export function signContract(draft: Data, id: string) {
  const contract = draft.loop.contracts.find((c) => c.id === id && c.personId === NOOR_ID)
  if (!contract || contract.status !== 'sent') return false
  contract.acceptedAt = today
  contract.status = contract.start <= today ? 'active' : 'accepted'
  return true
}

export function contractFor(data: Data, jobId: string) {
  return data.loop.contracts.find((c) => c.jobId === jobId && c.status !== 'ended')
}

export function projectLoop(data: Data, role: Role, jobs: Work[]): LoopState {
  const loop = data.loop
  const ids = new Set(jobs.map((j) => j.id))
  if (role === 'recruiter') return loop
  if (role === 'worker') {
    const people = loop.people.filter((p) => p.id === NOOR_ID)
    return {
      ...loop,
      people,
      shortlist: [],
      invitations: loop.invitations.filter((i) => i.personId === NOOR_ID),
      contracts: loop.contracts.filter((c) => c.personId === NOOR_ID),
    }
  }
  const invitations = loop.invitations.filter((i) => ids.has(i.jobId))
  const contracts = loop.contracts.filter((c) => ids.has(c.jobId))
  if (role === 'owner')
    return {
      people: [],
      invitations: invitations.map((i) => ({ ...i, workerRate: 0 })),
      contracts: contracts.map((c) => ({ ...c, workerRate: 0 })),
      shortlist: [],
      serial: loop.serial,
    }
  if (role === 'billing' || role === 'payroll' || role === 'approver' || role === 'ops')
    return { people: [], invitations, contracts, shortlist: [], serial: loop.serial }
  return { people: [], invitations: [], contracts: [], shortlist: [], serial: loop.serial }
}

export function payModelLabel(model: PayModel, t: T) {
  return {
    hourly: t('Hourly', 'بالساعة'),
    'fixed-price': t('Fixed price', 'سعر ثابت'),
    'monthly-salary': t('Monthly salary', 'راتب شهري'),
  }[model]
}

export function availabilityLabel(value: Availability, t: T) {
  return {
    active: t('Actively looking', 'يبحث عن عمل'),
    open: t('Open to offers', 'منفتح على العروض'),
    evenings: t('Evenings', 'مسائي'),
    weekends: t('Weekends', 'عطلة الأسبوع'),
    unavailable: t('Unavailable', 'غير متاح'),
  }[value]
}

export function assignmentLabel(value: Assignment, t: T) {
  return {
    available: t('Available', 'متاح'),
    shortlisted: t('Shortlisted', 'قائمة مختصرة'),
    invited: t('Invited', 'مدعو'),
    placed: t('Placed', 'معيّن'),
    inactive: t('Inactive', 'غير نشط'),
  }[value]
}

export function inviteLabel(status: InviteStatus, t: T) {
  return {
    sent: t('Sent', 'أُرسلت'),
    seen: t('Seen', 'شُوهدت'),
    accepted: t('Accepted', 'مقبولة'),
    declined: t('Declined', 'مرفوضة'),
    withdrawn: t('Withdrawn', 'سُحبت'),
  }[status]
}

export function contractLabel(status: ContractStatus, t: T) {
  return {
    draft: t('Draft', 'مسوّدة'),
    sent: t('Awaiting signature', 'بانتظار التوقيع'),
    accepted: t('Signed', 'موقّع'),
    active: t('Active', 'ساري'),
    ended: t('Ended', 'منتهٍ'),
  }[status]
}
