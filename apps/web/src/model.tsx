import type { WorkerExtra } from './Candidate'
import type { EmployerExtra } from './Employer'
import type { StaffExtra } from './Staff'
import type { AdminExtra } from './Admin'
import type { PayrollExtra } from './Payroll'
import type { BillingExtra } from './Billing'
import { seedLoop, type LoopState } from './loop'
export const roles = [
  'worker',
  'owner',
  'delegate',
  'recruiter',
  'ops',
  'support',
  'admin',
  'payroll',
  'approver',
  'billing',
] as const
export type Role = (typeof roles)[number]
export interface Work {
  id: string
  org: number
  branch: number
  title: string
  titleAr: string
  company: string
  companyAr: string
  location: string
  locationAr: string
  description: string
  descriptionAr: string
  date: string
  start: string
  end: string
  count: number
  rate: number
  billRate: number // hourly integer fils, billRate is private to billing
  status: 'draft' | 'open' | 'filling' | 'closed'
  assigned: boolean // to the current recruiter
  source: 'employer' | 'agent' | 'delegate'
  stage: 'none' | 'applied' | 'withdrawn' | 'shortlisted' | 'contacted' | 'offered' | 'placed' | 'rejected'
  mine: boolean // the current worker owns this application or assignment
  worker: string
  workerAr: string // current applicant or assigned worker
  shift: 'scheduled' | 'working' | 'submitted' | 'correction' | 'approved' | 'verified' | 'absent'
  hours: number
  requestedHours: number
  reason: string
  support: 'none' | 'open' | 'escalated' | 'resolved'
  issue: string
  pay:
    'none' | 'prepared' | 'approved' | 'ready' | 'dispatched' | 'paid' | 'failed' | 'reconciled' | 'reversed'
  bankReady: boolean
  adjustment: number
  late: boolean
  invoice:
    'none' | 'draft' | 'reviewed' | 'issued' | 'partial' | 'paid' | 'disputed' | 'credited' | 'reconciled'
  received: number
  credit: number
  dispute: string
  overdue: boolean
  agentActor: string
}
export interface Audit {
  scope?: string
  id: string
  role: Role
  actor: string
  message: string
  time: string
  job?: string
}
export interface Proposal {
  targets: string[]
  id: string
  role: Role
  actor: string
  scope: string
  subject: string
  status: 'proposed' | 'approved' | 'executed' | 'failed'
  result: string
}
export interface Data {
  jobs: Work[]
  active: string
  serial: number
  org: number
  branch: number
  document: 'ready' | 'missing' | 'offline'
  delegateEnabled: boolean
  audit: Audit[]
  proposals: Proposal[]
  revoked: Role[]
  workerExtra?: WorkerExtra
  employerExtra?: EmployerExtra
  staffExtra?: StaffExtra
  adminExtra?: AdminExtra
  payrollExtra?: PayrollExtra
  billingExtra?: BillingExtra
  loop: LoopState
  recruiterSeat: 'mariam' | 'yousef'
}
export type T = (en: string, ar: string) => string
export const today = '2026-12-22'
export interface Org {
  id: number
  name: string
  ar: string
  parent: number | null
}
export const branches = [
  ['Salmiya', 'السالمية'],
  ['Sharq', 'شرق'],
] as const
export const currentWorker = ['Noor Salem', 'نور سالم'] as const
export const delegateName = ['Faisal Mansour', 'فيصل منصور'] as const
const businesses = [
  ['Bayt Roasters', 'محمصة بيت'],
  ['Marble Studio', 'استوديو مرمر'],
  ['Relay Athletics', 'ريلاي للرياضة'],
  ['Loom & Leaf', 'نسيج وورق'],
  ['Fanar Gallery', 'معرض فنار'],
  ['Tide House', 'بيت المدّ'],
  ['Paper Moon', 'قمر وورق'],
  ['Canvas Market', 'سوق كانفس'],
  ['Field Notes', 'دفتر الحقل'],
  ['Citrus Kitchen', 'مطبخ حمضيات'],
  ['Daybreak', 'شروق'],
  ['Juno Garden', 'حديقة جونو'],
  ['Dune Design', 'تصميم كثبان'],
  ['Aster Lab', 'مختبر أستر'],
  ['Flux Media', 'فلكس للإعلام'],
  ['Ink Library', 'مكتبة حبر'],
  ['Kite Learning', 'تعليم طائرة'],
  ['Coral Club', 'نادي المرجان'],
]
const districts = [
  ...branches,
  ['Mishref', 'مشرف'],
  ['Shuwaikh', 'الشويخ'],
  ['Jabriya', 'الجابرية'],
  ['Hawally', 'حوّلي'],
  ['Sabah Al Salem', 'صباح السالم'],
  ['Kaifan', 'كيفان'],
  ['Adailiya', 'العديلية'],
  ['Al Rai', 'الري'],
  ['Fahaheel', 'الفحيحيل'],
  ['Qurain', 'القرين'],
  ['Bneid Al Gar', 'بنيد القار'],
  ['Kuwait City', 'مدينة الكويت'],
  ['Surra', 'السرّة'],
  ['Faiha', 'الفيحاء'],
  ['Dasma', 'الدسمة'],
  ['Shaab', 'الشعب'],
  ['Bayan', 'بيان'],
  ['Rumaithiya', 'الرميثية'],
  ['Daiya', 'الدعية'],
  ['Mangaf', 'المنقف'],
  ['Qortuba', 'قرطبة'],
  ['Yarmouk', 'اليرموك'],
  ['Fintas', 'الفنطاس'],
  ['Ahmadi', 'الأحمدي'],
  ['Abu Halifa', 'أبو حليفة'],
  ['Jahra', 'الجهراء'],
  ['Mahboula', 'المهبولة'],
]
export const orgs: Org[] = Array.from({ length: 535 }, (_, id) => {
  const index = id % businesses.length,
    [name, ar] = businesses[index],
    d = districts[Math.floor(id / businesses.length) - 1]
  if (id === 534) return { id, name: 'StudentHub', ar: 'ستودنت هب', parent: null }
  return d
    ? { id, parent: index, name: name + ' · ' + d[0], ar: ar + ' · ' + d[1] }
    : { id, name, ar, parent: 534 }
})
const positions = [
  [
    'Barista',
    'باريستا',
    'Prepare espresso and filter coffee alongside a senior barista. Training and a meal are included.',
    'حضّر القهوة المختصة مع باريستا خبير. يشمل الدوام تدريبًا ووجبة.',
  ],
  [
    'Studio assistant',
    'مساعد استوديو',
    'Set up shoots, check props and organize the studio between sessions.',
    'جهّز جلسات التصوير ورتّب الأدوات بين الجلسات.',
  ],
  [
    'Race crew',
    'منظّم سباق',
    'Check in runners and guide them through the start area.',
    'سجّل حضور المتسابقين وأرشدهم إلى نقطة البداية.',
  ],
  [
    'Bookshop associate',
    'مساعد مبيعات في مكتبة',
    'Help readers find titles and put together the weekly display.',
    'ساعد القرّاء في اختيار الكتب ونظّم ركن الإصدارات الأسبوعي.',
  ],
  [
    'Exhibition host',
    'مضيف معرض',
    'Welcome visitors and lead short gallery tours in Arabic and English.',
    'استقبل الزوّار وقدّم جولات قصيرة بالعربية والإنجليزية.',
  ],
  [
    'Guest services',
    'خدمة الزوّار',
    'Welcome visitors, manage bookings and assist with check-in.',
    'استقبل الزوّار وتابع الحجوزات وإجراءات الدخول.',
  ],
  [
    'Content creator',
    'صانع محتوى',
    'Film short clips and draft bilingual captions for the team.',
    'صوّر مقاطع قصيرة واكتب نصوصًا باللغتين لمراجعة الفريق.',
  ],
  [
    'Retail assistant',
    'مساعد مبيعات',
    'Help customers choose products and restock displays.',
    'ساعد العملاء في اختيار المنتجات ورتّب المعروضات.',
  ],
  [
    'Workshop guide',
    'مشرف ورشة',
    'Prepare materials and help students in small groups.',
    'جهّز الأدوات وساعد الطلبة ضمن مجموعات صغيرة.',
  ],
  [
    'Counter host',
    'موظف استقبال',
    'Take orders and coordinate collections with the kitchen.',
    'سجّل الطلبات ونسّق الاستلام مع المطبخ.',
  ],
  [
    'Event coordinator',
    'منسّق فعاليات',
    'Check the guest list and coordinate entry with the venue.',
    'راجع قائمة الحضور ونسّق الدخول مع إدارة القاعة.',
  ],
  [
    'Florist assistant',
    'مساعد تنسيق زهور',
    'Prepare bouquets and pack orders for pickup.',
    'نسّق الباقات وجهّز الطلبات للاستلام.',
  ],
]
export function makeJob(index: number): Work {
  const [title, titleAr, description, descriptionAr] = positions[0]
  return {
    id: 'R-' + index,
    org: 0,
    branch: 0,
    title,
    titleAr,
    company: orgs[0].name,
    companyAr: orgs[0].ar,
    location: branches[0][0],
    locationAr: branches[0][1],
    description,
    descriptionAr,
    date: today,
    start: '16:00',
    end: '21:00',
    count: 2,
    rate: 3250,
    billRate: 5250,
    status: 'open',
    assigned: false,
    source: 'employer',
    stage: 'none',
    mine: false,
    worker: '',
    workerAr: '',
    shift: 'scheduled',
    hours: 0,
    requestedHours: 0,
    reason: '',
    support: 'none',
    issue: '',
    pay: 'none',
    bankReady: true,
    adjustment: 0,
    late: false,
    invoice: 'none',
    received: 0,
    credit: 0,
    dispute: '',
    overdue: false,
    agentActor: '',
  }
}
const first = [
  ['Reem', 'ريم'],
  ['Fahad', 'فهد'],
  ['Bader', 'بدر'],
  ['Noura', 'نورة'],
  ['Jasem', 'جاسم'],
  ['Sara', 'سارة'],
  ['Lulu', 'لولو'],
  ['Yousef', 'يوسف'],
  ['Hind', 'هند'],
]
const last = [
  ['Ali', 'علي'],
  ['Salem', 'سالم'],
  ['Hamad', 'حمد'],
  ['Khalaf', 'خلف'],
  ['Nasser', 'ناصر'],
  ['Adel', 'عادل'],
  ['Jaber', 'جابر'],
  ['Saleh', 'صالح'],
  ['Meshari', 'مشاري'],
  ['Faisal', 'فيصل'],
  ['Sultan', 'سلطان'],
  ['Zaid', 'زيد'],
]
export function fixtures(): Data {
  const jobs = Array.from({ length: 112 }, (_, i) => {
    const j = makeJob(1042 - i)
    j.org = i < 18 ? i : i % 5 < 2 ? 0 : i % 5 === 2 ? 1 : i % 18
    j.branch = i < 18 ? i % 2 : i % 4 === 3 ? 1 : 0
    const org = orgs[j.org],
      locale = districts[j.org < 2 ? j.branch : i % 15]
    j.company = org.name
    j.companyAr = org.ar
    j.location = locale[0]
    j.locationAr = locale[1]
    ;[j.title, j.titleAr, j.description, j.descriptionAr] =
      positions[
        i < 18 ? i % 12 : j.org === 0 ? [0, 9, 5, 10, 0, 6][i % 6] : j.org === 1 ? [1, 6, 8][i % 3] : i % 12
      ]
    const start = [16, 9, 7, 12, 17, 10, 15][i % 7]
    j.start = String(start).padStart(2, '0') + ':00'
    j.end = String(start + 5).padStart(2, '0') + ':00'
    j.rate = [3250, 4000, 2750, 3000, 3500, 4250, 5000][i % 7]
    j.billRate = j.rate + 1750
    j.count = 1 + ((i * 7 + 1) % 4)
    j.assigned = i === 0 || i % 6 !== 2
    const offset = i < 24 ? i % 10 : i < 55 ? i % 6 : -1 - ((i - 55) % 21)
    j.date = new Date(Date.UTC(2026, 11, 22 + offset)).toISOString().slice(0, 10)
    if (i >= 24) {
      const a = first[i % 9],
        b = last[Math.floor(i / 9) % 12]
      j.mine = [24, 29, 32, 46, 55, 60, 65, 70, 73, 80, 87].includes(i)
      j.worker = j.mine ? currentWorker[0] : a[0] + ' ' + b[0]
      j.workerAr = j.mine ? currentWorker[1] : a[1] + ' ' + b[1]
      j.stage =
        i < 36 ? 'applied' : i < 39 ? 'shortlisted' : i < 42 ? 'contacted' : i < 46 ? 'offered' : 'placed'
      if (i === 29) j.stage = 'offered'
      if (j.stage !== 'applied') j.status = 'filling'
      if (j.stage === 'placed') j.assigned = true
      if (i >= 55) {
        j.shift =
          i < 60
            ? 'submitted'
            : i < 63
              ? 'correction'
              : i < 68
                ? 'approved'
                : i === 68
                  ? 'absent'
                  : 'verified'
        j.hours = i === 68 ? 0 : 4 + (i % 5) * 0.5
        if (j.shift === 'correction') {
          j.requestedHours = 5
          j.reason = 'Clock-out · 21:00'
        }
        if (i % 6 === 0 || i === 55) {
          j.support = i % 4 ? 'open' : 'escalated'
          j.issue = ''
        }
        if (i >= 69) {
          j.bankReady = i !== 71
          if (i >= 75) {
            j.pay = (
              ['prepared', 'approved', 'ready', 'dispatched', 'failed', 'paid', 'reconciled', 'none'] as const
            )[(i - 75) % 8]
            j.invoice = (
              ['draft', 'reviewed', 'issued', 'partial', 'disputed', 'issued', 'paid', 'reconciled'] as const
            )[(i - 75) % 8]
            if (j.invoice === 'partial') j.received = 5000
            if (j.invoice === 'paid' || j.invoice === 'reconciled')
              j.received = Math.round(j.billRate * j.hours)
            j.overdue = j.invoice === 'issued' && i > 82
            if (j.overdue) j.date = '2026-10-28'
            j.late = j.pay === 'failed' || i === 87
          }
          if (i === 70) j.late = true
        }
      }
    }
    return j
  })
  return {
    jobs,
    active: jobs[0].id,
    serial: 1043,
    org: 0,
    branch: 0,
    document: 'ready',
    delegateEnabled: true,
    proposals: [],
    revoked: [],
    audit: [{ id: 'E-700', role: 'admin', actor: 'Dana Ali', message: 'ORG-001 · P-701', time: '08:42' }],
    loop: seedLoop(jobs),
    recruiterSeat: 'mariam',
  }
}
