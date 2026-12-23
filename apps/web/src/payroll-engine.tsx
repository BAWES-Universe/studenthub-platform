import { today, type Work, type Role, type Data, type T } from './model'
import { decimal, validDate, type SalaryEntry } from './salary-file'

export type PayrollAction =
  | 'bank'
  | 'prepare'
  | 'approve'
  | 'return'
  | 'ready'
  | 'dispatch'
  | 'acknowledge'
  | 'fail'
  | 'reconcile'
  | 'requestReversal'
  | 'reverse'
  | 'decline'

export interface PayRecord {
  entry: SalaryEntry
  operator: string
  run: string
  origin: 'csv' | 'entry' | 'shift'
  reversal?: { by: string; reason: string }
  events: {
    action: PayrollAction
    actor: string
    amount: number
    run: string
    note: string
    input?: SalaryEntry
  }[]
}

export interface PayrollExtra {
  sequence: number
  records: Record<string, PayRecord>
}

export const verified = (w: Work) => w.stage === 'placed' && w.shift === 'verified'
export const basePay = (w: Work) => Math.round(w.rate * w.hours)
export const totalPay = (w: Work) => basePay(w) + w.adjustment
export const needsInput = (w: Work) => ['none', 'failed', 'reversed'].includes(w.pay)
export const booked = (w: Work) => w.pay === 'paid' || w.pay === 'reconciled'
export const reference = (w: Work) => 'TS-' + w.id.slice(2)

export function initialEntry(w: Work): SalaryEntry {
  return {
    placement: w.id,
    period: w.date.slice(0, 7),
    effective: w.date > today ? w.date : today,
    hours: String(w.hours),
    rate: (w.rate / 1000).toFixed(3),
    adjustment: (w.adjustment / 1000).toFixed(3),
    source: reference(w),
    reason: '',
  }
}

export function readRecord(data: Data, w: Work, t: T): PayRecord {
  return (
    data.payrollExtra?.records[w.id] ?? {
      entry: { ...initialEntry(w), reason: w.adjustment ? t('Shift allowance', 'بدل وردية') : '' },
      run: w.pay === 'none' ? '—' : 'PR-' + w.id.slice(2),
      operator: w.pay === 'none' ? '—' : t('Noura · Payroll', 'نورة · الرواتب'),
      events: [],
      origin: 'shift',
    }
  )
}

export function payLabel(p: Work['pay'], t: T) {
  const labels = {
    none: t('Verified', 'تم التحقّق'),
    prepared: t('Awaiting approval', 'بانتظار الاعتماد'),
    approved: t('Approved', 'معتمد'),
    ready: t('File ready', 'الملف جاهز'),
    dispatched: t('Awaiting bank', 'بانتظار البنك'),
    paid: t('Paid', 'تم الدفع'),
    reconciled: t('Reconciled', 'تمت المطابقة'),
    failed: t('Transfer failed', 'تعذّر التحويل'),
    reversed: t('Reversed', 'تم عكس القيد'),
  }
  return labels[p]
}

export function verb(action: PayrollAction, t: T) {
  return {
    bank: t('Verify bank details', 'تأكيد بيانات البنك'),
    prepare: t('Submit for approval', 'إرسال للاعتماد'),
    approve: t('Approve pay', 'اعتماد الراتب'),
    return: t('Return for changes', 'إعادة للتعديل'),
    ready: t('Prepare bank file', 'تجهيز ملف البنك'),
    dispatch: t('Record dispatch', 'تسجيل الإرسال'),
    acknowledge: t('Record bank payment', 'تسجيل تأكيد الدفع'),
    fail: t('Record failure', 'تسجيل التعذّر'),
    reconcile: t('Reconcile payment', 'مطابقة الدفعة'),
    requestReversal: t('Request reversal', 'طلب عكس القيد'),
    reverse: t('Approve reversal', 'اعتماد عكس القيد'),
    decline: t('Decline reversal', 'رفض عكس القيد'),
  }[action]
}

export function receipt(action: PayrollAction, t: T) {
  return {
    bank: t('Bank details verified', 'تم التحقّق من بيانات البنك'),
    prepare: t('Submitted for independent approval', 'أُرسلت للمراجعة المستقلّة'),
    approve: t('Pay approved', 'اعتُمد الراتب'),
    return: t('Returned for changes', 'أُعيدت للتعديل'),
    ready: t('Bank file ready', 'ملف البنك جاهز'),
    dispatch: t('Dispatch recorded', 'سُجّل إرسال الملف'),
    acknowledge: t('Bank payment recorded', 'سُجّل تأكيد الدفع'),
    fail: t('Transfer failed', 'تعذّر التحويل'),
    reconcile: t('Payment reconciled', 'تمت مطابقة الدفعة'),
    requestReversal: t('Reversal requested', 'طُلب عكس القيد'),
    reverse: t('Reversal approved', 'اعتُمد عكس القيد'),
    decline: t('Reversal declined', 'رُفض عكس القيد'),
  }[action]
}

// Return all actionable validation errors. Never commit a valid subset of a bad import.
export function review(entries: SalaryEntry[], jobs: Work[], t: T) {
  return entries.map((entry) => {
    const errors: string[] = []
    const flags: string[] = []
    const w = jobs.find((j) => j.id === entry.placement && verified(j))
    const rate = decimal(entry.rate, 3)
    const hours = decimal(entry.hours, 3)
    const adjustment = decimal(entry.adjustment, 3, true)
    if (entries.filter((e) => e.placement === entry.placement).length > 1) {
      errors.push(t('Duplicate placement', 'تكليف مكرّر'))
    }
    if (!w) errors.push(t('No verified shift for this placement', 'لا توجد وردية مُحقّقة لهذا التكليف'))
    if (w) {
      if (!needsInput(w)) errors.push(t('Pay already recorded', 'سبق تسجيل الراتب'))
      if (!w.bankReady) errors.push(t('Bank details missing', 'بيانات البنك ناقصة'))
      if (rate === null || rate <= 0 || rate !== w.rate)
        errors.push(t('Rate differs from the placement', 'الأجر يختلف عن التكليف'))
      if (hours === null || hours <= 0 || hours > 24000 || hours !== Math.round(w.hours * 1000)) {
        errors.push(t('Enter the verified hours', 'أدخل الساعات المُعتمدة'))
      }
      if (entry.period !== w.date.slice(0, 7))
        errors.push(t('Period must match shift month', 'اختر شهر الوردية'))
      if (!validDate(entry.effective) || entry.effective < w.date) {
        errors.push(t('Use a valid date on or after the shift', 'أدخل تاريخ الوردية أو تاريخًا لاحقًا'))
      } else if (entry.effective.slice(0, 7) > entry.period || w.late || w.pay === 'reversed') {
        flags.push(t('Late entry or correction', 'إدخال أو تصحيح متأخّر'))
      }
      if (adjustment === null || basePay(w) + adjustment <= 0) {
        errors.push(
          t(
            'Net pay must be positive. Use up to three decimals.',
            'يجب أن يكون الصافي موجبًا وبثلاث منازل عشرية كحد أقصى.',
          ),
        )
      } else if (Math.abs(adjustment) * 5 >= basePay(w)) {
        flags.push(t('Adjustment of 20% or more', 'تسوية بنسبة ٢٠٪ أو أكثر'))
      }
      if ((adjustment || w.pay === 'reversed' || w.pay === 'failed') && !entry.reason.trim()) {
        errors.push(t('Explain the adjustment or correction', 'وضّح سبب التسوية أو التصحيح'))
      }
      if (!entry.source.trim()) errors.push(t('Source reference required', 'أضف مرجع المستند'))
      if (entry.source.length > 160 || entry.reason.length > 160)
        errors.push(t('Maximum 160 characters per field', 'الحد الأقصى ١٦٠ حرفًا لكل حقل'))
    }
    return { w, entry, errors, flags, amount: w && adjustment !== null ? basePay(w) + adjustment : 0 }
  })
}

export function amountChanged(w: Work, record: PayRecord) {
  return (
    !needsInput(w) &&
    !booked(w) &&
    (decimal(record.entry.hours, 3) !== Math.round(w.hours * 1000) ||
      decimal(record.entry.rate, 3) !== w.rate ||
      decimal(record.entry.adjustment, 3, true) !== w.adjustment ||
      record.entry.period !== w.date.slice(0, 7))
  )
}

export function available(w: Work, record: PayRecord, role: Role, actor: string): PayrollAction[] {
  if (!verified(w)) return []
  if (role === 'approver') {
    if (record.reversal && booked(w) && actor !== record.reversal.by) return ['reverse', 'decline']
    if (w.pay === 'prepared' && actor !== record.operator) {
      return w.bankReady && totalPay(w) > 0 && !amountChanged(w, record) ? ['approve', 'return'] : ['return']
    }
  }
  if (role !== 'payroll' || record.reversal || amountChanged(w, record)) return []
  if (!w.bankReady && !booked(w) && w.pay !== 'dispatched') return ['bank']
  switch (w.pay) {
    case 'none':
    case 'failed':
    case 'reversed':
      return ['prepare']
    case 'approved':
      return ['ready']
    case 'ready':
      return ['dispatch']
    case 'dispatched':
      return ['acknowledge', 'fail']
    case 'paid':
      return ['reconcile', 'requestReversal']
    case 'reconciled':
      return ['requestReversal']
    default:
      return []
  }
}

export const reasonRequired = (k: PayrollAction) =>
  ['return', 'fail', 'requestReversal', 'decline'].includes(k)

export const documentCodes: Partial<Record<PayrollAction, string>> = {
  reconcile: 'ST',
  acknowledge: 'ACK',
  dispatch: 'OUT',
  ready: 'FILE',
  bank: 'BV',
}

const transition: Partial<Record<PayrollAction, Work['pay']>> = {
  prepare: 'prepared',
  approve: 'approved',
  return: 'none',
  ready: 'ready',
  dispatch: 'dispatched',
  acknowledge: 'paid',
  fail: 'failed',
  reconcile: 'reconciled',
  reverse: 'reversed',
}

function store(draft: Data) {
  return (draft.payrollExtra ??= { sequence: 0, records: {} })
}

// Guard the operation a second time, against the current draft. The role and the
// operator are supplied by the active workspace, never read from the file.
export function prepareRun(
  draft: Data,
  entries: SalaryEntry[],
  csv: boolean,
  role: Role,
  actor: string,
  t: T,
) {
  if (role !== 'payroll' || !entries.length || entries.length > 100) return false
  const rows = review(entries, draft.jobs, t)
  if (rows.some((row) => row.errors.length || !row.w)) return false
  const book = store(draft)
  const run = 'PR-' + (7000 + ++book.sequence)
  for (const { w, entry, amount } of rows) {
    if (!w) continue
    const previous = readRecord(draft, w, t)
    w.adjustment = decimal(entry.adjustment, 3, true) ?? 0
    w.pay = 'prepared'
    book.records[w.id] = {
      operator: actor,
      entry: { ...entry },
      run,
      origin: csv ? 'csv' : 'entry',
      events: [
        ...previous.events,
        { action: 'prepare', run, actor, amount, note: entry.reason, input: { ...entry } },
      ],
    }
  }
  return true
}

export function recordStep(
  draft: Data,
  id: string,
  action: PayrollAction,
  role: Role,
  actor: string,
  note: string,
  t: T,
) {
  const w = draft.jobs.find((j) => j.id === id)
  if (!w || action === 'prepare' || ((reasonRequired(action) || documentCodes[action]) && !note.trim()))
    return false
  const previous = readRecord(draft, w, t)
  if (!available(w, previous, role, actor).includes(action)) return false
  const book = store(draft)
  const record = (book.records[id] ??= previous)
  if (action === 'bank') w.bankReady = true
  if (action === 'requestReversal') record.reversal = { by: actor, reason: note }
  if (action === 'reverse' || action === 'decline') delete record.reversal
  w.pay = transition[action] ?? w.pay
  record.events.push({
    actor,
    action,
    note,
    run: record.run,
    amount: action === 'reverse' ? -totalPay(w) : totalPay(w),
  })
  return true
}
