// Synthetic invoice journal. A transfer report is never evidence of settlement.
// The invoice captures client terms and never takes a rate from worker payroll.
import { today, type Data, type Role, type T, type Work } from './model'

export type PostingKind =
  | 'draft'
  | 'review'
  | 'issue'
  | 'ack'
  | 'report'
  | 'receive'
  | 'match'
  | 'dispute'
  | 'credit'
  | 'resolve'
  | 'confirm'
  | 'returnReport'
export interface PostingInput {
  kind: PostingKind
  amount?: number
  reference?: string
  note?: string
}
interface Posting extends PostingInput {
  by: string
  date: string
}
interface Snapshot {
  hours: number
  tariff: number
  org: number
  branch: number
  day: string
}
interface Journal {
  terms: Snapshot
  events: Posting[]
}
export interface BillingExtra {
  records: Record<string, Journal>
}

const dayMs = 86_400_000
const datePlus = (days: number) => new Date(Date.parse(today) + days * dayMs).toISOString().slice(0, 10)
const notIssued = new Set<Work['invoice']>(['none', 'draft', 'reviewed'])

export const invoiceId = (id: string) => 'INV-' + id.replace(/^R-/, '')
export function invoiceLabel(job: Work, t: T) {
  return {
    none: t('Ready to bill', 'جاهز للفوترة'),
    draft: t('Draft', 'مسوّدة'),
    reviewed: t('Reviewed', 'تمت المراجعة'),
    issued: t('Issued', 'صادرة'),
    partial: t('Part paid', 'سداد جزئي'),
    paid: t('Paid · match due', 'مدفوعة بانتظار المطابقة'),
    disputed: t('Disputed', 'قيد الاعتراض'),
    credited: t('Credit applied', 'طُبّق الإشعار الدائن'),
    reconciled: t('Reconciled', 'تمت المطابقة'),
  }[job.invoice]
}
export function postingTitle(kind: PostingKind, t: T) {
  return {
    draft: t('Draft created', 'إنشاء المسوّدة'),
    review: t('Lines reviewed', 'مراجعة البنود'),
    issue: t('Invoice issued', 'إصدار الفاتورة'),
    ack: t('Receipt acknowledged', 'تأكيد استلام الفاتورة'),
    report: t('Transfer reported', 'إبلاغ عن تحويل'),
    receive: t('Payment recorded', 'تسجيل الدفعة'),
    match: t('Payment matched', 'مطابقة الدفعة'),
    dispute: t('Dispute opened', 'تقديم اعتراض'),
    credit: t('Credit note issued', 'إصدار إشعار دائن'),
    resolve: t('Dispute resolved', 'تسوية الاعتراض'),
    returnReport: t('Transfer returned for correction', 'إرجاع بلاغ التحويل للتصحيح'),
    confirm: t('Statement confirmed', 'تأكيد كشف الحساب'),
  }[kind]
}

export function canReadInvoice(data: Data, job: Work, role: Role) {
  // Sadu revocation disables the assistant. Manual billing stays available.
  if (role !== 'billing' && data.revoked.includes(role)) return false
  if (role === 'owner') {
    return job.org === data.org && job.branch === data.branch && !notIssued.has(job.invoice)
  }
  return (
    role === 'billing' &&
    (job.invoice !== 'none' || (job.stage === 'placed' && job.shift === 'verified' && job.hours > 0))
  )
}

function currentTerms(j: Work): Snapshot {
  return { hours: j.hours, tariff: j.billRate, org: j.org, branch: j.branch, day: j.date }
}
function journal(data: Data, j: Work): Journal {
  const saved = data.billingExtra?.records[j.id]
  if (saved) return saved
  const terms = currentTerms(j)
  const events: Posting[] = []
  if (!notIssued.has(j.invoice)) {
    // Synthetic seed dates are fixed in Kuwait's business calendar, never client wall time.
    const daysSinceShift = Math.max(0, (Date.parse(today) - Date.parse(j.date)) / dayMs)
    const age = j.overdue ? daysSinceShift : Math.min(daysSinceShift, 5)
    events.push({ kind: 'issue', date: datePlus(-age), by: '' })
    if (j.received > 0) {
      const reference = 'RC-' + j.id
      events.push({
        kind: 'receive',
        amount: j.received,
        date: datePlus(-Math.min(age, 2)),
        reference,
        by: '',
      })
      if (j.invoice !== 'paid')
        events.push({
          kind: 'match',
          amount: j.received,
          date: datePlus(-Math.min(age, 1)),
          reference,
          by: '',
        })
    }
    if (j.credit > 0)
      events.push({ kind: 'credit', date: today, reference: 'CN-' + j.id + '-1', by: '', amount: j.credit })
    if (j.invoice === 'disputed') events.push({ kind: 'dispute', note: j.dispute, by: '', date: today })
  }
  return { terms, events }
}

export function invoiceInfo(data: Data, job: Work) {
  const { terms, events } = journal(data, job)
  const gross = Math.round(terms.tariff * terms.hours)
  const due = gross - job.received - job.credit
  const issued = events.find((e) => e.kind === 'issue')?.date
  const dueDate = issued ? new Date(Date.parse(issued) + dayMs * 14).toISOString().slice(0, 10) : ''
  const age = dueDate && due > 0 ? Math.max(0, (Date.parse(today) - Date.parse(dueDate)) / dayMs) : 0
  const last = events.at(-1)
  const report = last?.kind === 'report' ? last : undefined
  const receipt = last?.kind === 'receive' ? last : undefined
  const stale =
    !issued &&
    (job.shift !== 'verified' ||
      job.stage !== 'placed' ||
      terms.tariff !== job.billRate ||
      terms.hours !== job.hours ||
      terms.day !== job.date ||
      terms.org !== job.org ||
      terms.branch !== job.branch)
  const ack = events.some((e) => e.kind === 'ack')
  const confirmed = events.some((e) => e.kind === 'confirm')
  const hold = job.invoice === 'disputed'
  const settled = due === 0 && !receipt && !hold && !!issued
  return {
    terms,
    events,
    gross,
    due,
    issued,
    dueDate,
    age,
    report,
    receipt,
    stale,
    ack,
    confirmed,
    hold,
    settled,
  }
}

export function actionsFor(data: Data, j: Work, role: Role): PostingKind[] {
  if (!canReadInvoice(data, j, role)) return []
  const v = invoiceInfo(data, j)
  if (v.stale || !Number.isSafeInteger(v.gross) || v.gross < 1 || v.due < 0) return []
  if (role === 'owner') {
    if (v.settled) return v.confirmed ? [] : ['confirm']
    if (v.hold || v.report || v.receipt) return []
    return v.ack ? ['report', 'dispute'] : ['ack', 'dispute']
  }
  if (j.invoice === 'none') return ['draft']
  if (j.invoice === 'draft') return ['review']
  if (j.invoice === 'reviewed') return ['issue']
  if (v.hold) return ['credit', 'resolve']
  if (v.report) return ['receive', 'returnReport']
  if (v.receipt) return ['match']
  return v.due > 0 ? ['receive'] : []
}

// Convert decimal text to integer fils without rounding an imprecise input.
// Accept both Eastern Arabic and Latin digits as well as the Arabic decimal mark.
export function readFils(text: string): number {
  const value = text
    .trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632))
    .replace('٫', '.')
  if (!/^\d{1,10}(\.\d{1,3})?$/.test(value)) return 0
  const [dinar, decimal = ''] = value.split('.')
  return Number(dinar) * 1000 + Number(decimal.padEnd(3, '0'))
}
const canonical = (x: string) => x.trim().toUpperCase()
export function invalidPosting(data: Data, j: Work, role: Role, input: PostingInput, t: T): string {
  if (!actionsFor(data, j, role).includes(input.kind))
    return t('This action is no longer available.', 'لم يعد هذا الإجراء متاحًا.')
  const v = invoiceInfo(data, j)
  if (['credit', 'receive', 'report'].includes(input.kind)) {
    const amount = input.amount ?? 0
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > v.due)
      return t(
        'Enter a positive amount within the balance, up to three decimals.',
        'أدخل مبلغًا موجبًا لا يتجاوز الرصيد، بثلاث منازل عشرية كحد أقصى.',
      )
  }
  if (input.kind === 'receive' || input.kind === 'report') {
    const ref = canonical(input.reference ?? '')
    if (!/^[\p{L}\p{N}._/-]{3,36}$/u.test(ref))
      return t(
        'Use a reference of 3–36 characters without spaces.',
        'أدخل مرجعًا من ٣ إلى ٣٦ حرفًا أو رقمًا دون مسافات.',
      )
    if (v.report && (v.report.amount !== input.amount || canonical(v.report.reference ?? '') !== ref))
      return t('Match the reported amount and reference.', 'طابق المبلغ والمرجع مع بلاغ التحويل.')
    if (v.events.some((e) => e.kind === 'receive' && canonical(e.reference ?? '') === ref))
      return t('This reference was recorded on this invoice.', 'سُجّل هذا المرجع على الفاتورة من قبل.')
  }
  if (['dispute', 'credit', 'resolve', 'returnReport'].includes(input.kind) && !input.note?.trim())
    return t('Add a reason for the other party.', 'اكتب السبب ليطّلع عليه الطرف الآخر.')
  return ''
}

export function postInvoice(data: Data, id: string, role: Role, actor: string, input: PostingInput): boolean {
  const j = data.jobs.find((job) => job.id === id)
  if (!j || invalidPosting(data, j, role, input, (en) => en)) return false
  const v = invoiceInfo(data, j)
  const { kind } = input
  const item: Posting = { date: today, kind, by: actor }
  if (kind === 'credit' || kind === 'receive' || kind === 'report') item.amount = input.amount
  if (kind === 'report' || kind === 'receive') item.reference = canonical(input.reference ?? '')
  if (kind === 'dispute' || kind === 'credit' || kind === 'resolve' || kind === 'returnReport')
    item.note = input.note?.trim()
  if (kind === 'draft') j.invoice = 'draft'
  if (kind === 'review') j.invoice = 'reviewed'
  if (kind === 'issue') {
    j.invoice = 'issued'
    j.overdue = false
  }
  if (kind === 'dispute') {
    j.dispute = item.note ?? ''
    j.invoice = 'disputed'
  }
  if (kind === 'receive') {
    j.received += input.amount ?? 0
    j.invoice = j.received + j.credit === v.gross ? 'paid' : 'partial'
  }
  if (kind === 'match') {
    item.amount = v.receipt?.amount
    item.reference = v.receipt?.reference
    j.invoice = v.due === 0 ? 'reconciled' : 'partial'
  }
  if (kind === 'credit') {
    j.credit += input.amount ?? 0
    j.invoice = 'credited'
    j.dispute = ''
    item.reference = 'CN-' + j.id + '-' + (1 + v.events.filter((e) => e.kind === 'credit').length)
  }
  if (kind === 'resolve') {
    j.dispute = ''
    j.invoice = j.received > 0 ? 'partial' : j.credit > 0 ? 'credited' : 'issued'
  }
  if (v.gross === j.received + j.credit) j.overdue = false
  data.billingExtra ??= { records: {} }
  data.billingExtra.records[id] = { terms: v.terms, events: [...v.events, item] }
  return true
}

// Account-scoped journal projection. Never pass other branches' draft history
// or internal reviewer details through the employer-facing contract.
export function billingProjection(data: Data, role: Role): BillingExtra | undefined {
  if (!data.billingExtra || (role !== 'billing' && data.revoked.includes(role))) return
  if (role === 'billing') return data.billingExtra
  if (role !== 'owner') return
  const records: BillingExtra['records'] = {}
  for (const j of data.jobs) {
    const history = data.billingExtra.records[j.id]
    if (!history || !canReadInvoice(data, j, role)) continue
    records[j.id] = {
      terms: history.terms,
      events: history.events
        .filter((e) => e.kind !== 'draft' && e.kind !== 'review')
        .map((e) => ({ ...e, by: '' })),
    }
  }
  return { records }
}
