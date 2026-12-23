import {
  Compass,
  Files,
  CalendarDays,
  Wallet,
  UserRound,
  BriefcaseBusiness,
  UsersRound,
  Clock3,
  ReceiptText,
  ClipboardList,
  ScanSearch,
  BookOpenCheck,
  Phone,
  Headphones,
  Building2,
  ShieldCheck,
  Database,
  History,
  TriangleAlert,
  Calculator,
  PanelsTopLeft,
  ScrollText,
  CreditCard,
  MessagesSquare,
  PlaneTakeoff,
  CalendarCheck2,
  type LucideIcon,
} from 'lucide-react'
import { currentWorker, delegateName, type T, type Role, type Work } from './model'
export const actors: Record<Role, readonly [string, string]> = {
  worker: currentWorker,
  owner: ['Dana Nasser', 'دانة ناصر'],
  delegate: delegateName,
  recruiter: ['Mariam Bader', 'مريم بدر'],
  ops: ['Omar Saleh', 'عمر صالح'],
  support: ['Laila Sami', 'ليلى سامي'],
  admin: ['Ali Fahad', 'علي فهد'],
  payroll: ['Hamad Sami', 'حمد سامي'],
  approver: ['Hessa Ali', 'حصّة علي'],
  billing: ['Reem Nabil', 'ريم نبيل'],
}
export const roleNames = (t: T) => ({
  worker: t('Job seeker', 'الباحث عن عمل'),
  owner: t('Employer', 'صاحب العمل'),
  delegate: t('Delegate', 'المندوب'),
  recruiter: t('Recruitment', 'التوظيف'),
  ops: t('Operations', 'العمليات'),
  support: t('Support', 'الدعم'),
  admin: t('Administration', 'الإدارة'),
  payroll: t('Payroll', 'الرواتب'),
  approver: t('Pay approval', 'اعتماد الرواتب'),
  billing: t('Billing', 'الفوترة'),
})
export const pages: Record<Role, string[]> = {
  worker: ['discover', 'applications', 'shifts', 'mypay', 'profile'],
  owner: ['hiring', 'team', 'time', 'invoices'],
  delegate: ['hiring', 'team', 'time'],
  recruiter: ['requests', 'applicants', 'pool', 'contacts'],
  ops: ['operations', 'attendance', 'corrections'],
  support: ['cases', 'followup'],
  admin: ['organizations', 'people', 'access', 'reference', 'audit', 'exceptions'],
  payroll: ['inputs', 'runs', 'ledger'],
  approver: ['runs', 'ledger'],
  billing: ['billing', 'receipts', 'disputes'],
}
export function navigation(t: T): Record<string, [string, LucideIcon]> {
  return {
    discover: [t('Discover', 'اكتشف'), Compass],
    applications: [t('Applications', 'طلباتي'), Files],
    shifts: [t('Shifts', 'وردياتي'), CalendarDays],
    mypay: [t('Earnings', 'أجوري'), Wallet],
    profile: [t('Profile', 'ملفي'), UserRound],
    hiring: [t('Hiring', 'التوظيف'), BriefcaseBusiness],
    team: [t('Team', 'الفريق'), UsersRound],
    time: [t('Timesheets', 'الساعات'), Clock3],
    invoices: [t('Invoices', 'الفواتير'), ReceiptText],
    requests: [t('Requests', 'الطلبات'), ClipboardList],
    applicants: [t('Applicants', 'المتقدّمون'), UsersRound],
    pool: [t('Find people', 'المرشحون'), ScanSearch],
    contacts: [t('Contact log', 'التواصل'), Phone],
    operations: [t('Dispatch', 'التوزيع'), PanelsTopLeft],
    attendance: [t('Attendance', 'الحضور'), CalendarCheck2],
    corrections: [t('Corrections', 'التعديلات'), BookOpenCheck],
    cases: [t('Cases', 'التذاكر'), Headphones],
    followup: [t('Follow-up', 'المتابعة'), MessagesSquare],
    organizations: [t('Companies', 'المؤسسات'), Building2],
    people: [t('People', 'الأشخاص'), UsersRound],
    access: [t('Access', 'الصلاحيات'), ShieldCheck],
    reference: [t('Reference data', 'البيانات المرجعية'), Database],
    audit: [t('Audit log', 'سجلّ التدقيق'), History],
    exceptions: [t('Exceptions', 'الاستثناءات'), TriangleAlert],
    inputs: [t('Salary inputs', 'الرواتب'), Calculator],
    runs: [t('Pay runs', 'الدفعات'), PlaneTakeoff],
    ledger: [t('Ledger', 'السجلّ'), ScrollText],
    billing: [t('Invoices', 'الفواتير'), ReceiptText],
    receipts: [t('Receipts', 'التحصيل'), CreditCard],
    disputes: [t('Disputes', 'الاعتراضات'), MessagesSquare],
  }
}
export function destination(r: Role, j: Work, current: string) {
  if (r === 'worker')
    return j.mine
      ? j.stage === 'placed'
        ? j.shift === 'verified'
          ? 'mypay'
          : 'shifts'
        : 'applications'
      : 'discover'
  if (r === 'owner' && current === 'invoices' && !['none', 'draft', 'reviewed'].includes(j.invoice))
    return current
  if (r === 'owner' || r === 'delegate') {
    if (j.stage === 'placed' && ['submitted', 'correction', 'approved', 'verified'].includes(j.shift)) return 'time'
    if (j.stage === 'placed') return 'team'
    return 'hiring'
  }
  if (r === 'support') return j.support === 'none' ? 'followup' : 'cases'
  if (r === 'ops')
    return j.stage !== 'placed' ? 'operations' : j.shift === 'correction' ? 'corrections' : 'attendance'
  if (r === 'recruiter') return 'requests'
  if (r === 'billing') return 'billing'
  return ['paid', 'reconciled', 'reversed'].includes(j.pay)
    ? 'ledger'
    : r === 'payroll' && j.pay === 'none'
      ? 'inputs'
      : 'runs'
}
