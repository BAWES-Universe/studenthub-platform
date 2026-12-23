import { branches, delegateName, orgs, type Data, type Org, type T } from './model'

export type Scope = 'delegate' | 'member' | 'manager'
export interface Member {
  id: number
  name: string
  ar: string
  org: number
  scope: Scope
  store: number | null
  cancelledInvitation?: boolean
  state: 'active' | 'pending' | 'revoked'
}
export interface Entry {
  id: number
  name: string
  ar: string
  archived: boolean
}
export type Reference = Entry & { group: 'areas' | 'brands' | 'degrees' | 'tags' }
export type Triage = { owner?: string; state: 'open' | 'escalated' | 'resolved'; note?: string }
export interface AdminExtra {
  organizations: Org[]
  stores: Record<number, Entry[]>
  members: Member[]
  catalogue: Reference[]
  triage: Record<number, Triage>
}

export const orgCode = (id: number) => 'ORG-' + String(id + 1).padStart(3, '0')
export const memberCode = (id: number) => 'P-' + (701 + id)
export const localeName = (row: Pick<Org, 'name' | 'ar'>, t: T) => t(row.name, row.ar)
export const scopeName = (scope: Scope, t: T) =>
  ({
    delegate: t('Employer delegate', 'مندوب الشركة'),
    manager: t('Store manager', 'مدير الفرع'),
    member: t('Company member', 'عضو في الشركة'),
  })[scope]

export function normalize(value: string) {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[٠-٩۰-۹]/g, (n) => String(n.charCodeAt(0) % 16))
    .replace(/[ى]/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\p{M}\sـ.,_-]/gu, '')
}

export function matches(term: string, ...fields: string[]) {
  const key = normalize(term)
  return fields.some((field) => normalize(field).includes(key))
}

export const hasName = (entries: Pick<Entry, 'name' | 'ar'>[], name: string, ar: string) =>
  entries.some((row) =>
    [normalize(name), normalize(ar)].some((key) => key === normalize(row.name) || key === normalize(row.ar)),
  )

export const adminOrgs = (data: Data): Org[] =>
  data.adminExtra?.organizations.length ? [...orgs, ...data.adminExtra.organizations] : orgs

export const rootId = 534

const memberNames = [
  delegateName,
  ['Reem Adel', 'ريم عادل'],
  ['Nasser Zaid', 'ناصر زيد'],
  ['Rana Salem', 'رنا سالم'],
  ['Talal Bader', 'طلال بدر'],
  ['Salma Fares', 'سلمى فارس'],
  ['Omar Saleh', 'عمر صالح'],
  ['Hind Jasem', 'هند جاسم'],
  ['Fahad Waleed', 'فهد وليد'],
  ['Mona Yasin', 'منى ياسين'],
  ['Nour Ali', 'نور علي'],
  ['Adam Sami', 'آدم سامي'],
  ['Aisha Abbas', 'عائشة عباس'],
  ['Hassan Omar', 'حسن عمر'],
  ['Maryam Salah', 'مريم صلاح'],
  ['Sarah Nabeel', 'سارة نبيل'],
  ['Ali Sabri', 'علي صبري'],
  ['Hana Ahmed', 'هناء أحمد'],
  ['Rami Majed', 'رامي ماجد'],
  ['Sara Mansour', 'سارة منصور'],
  ['Hamed Nasr', 'حامد نصر'],
] as const

const seedMembers = memberNames.map(([name, ar], id): Member => ({
  id,
  name,
  ar,
  org: Math.floor(id / 3),
  scope: (['delegate', 'manager', 'member'] as const)[id % 3],
  store: id % 3 === 2 ? null : 0,
  state: id === 7 || id === 4 ? 'pending' : id === 9 ? 'revoked' : 'active',
}))

const referenceNames = [
  ['areas', 'Salmiya', 'السالمية'],
  ['areas', 'Sharq', 'شرق'],
  ['areas', 'Shuwaikh', 'الشويخ'],
  ['areas', 'Hawally', 'حولي'],
  ['brands', 'Mismar', 'مسمار'],
  ['brands', 'Folio', 'فوليو'],
  ['brands', 'Luma', 'لوما'],
  ['degrees', 'Diploma', 'دبلوم'],
  ['degrees', 'Bachelor’s degree', 'بكالوريوس'],
  ['degrees', 'Master’s degree', 'ماجستير'],
  ['tags', 'Retail', 'البيع بالتجزئة'],
  ['tags', 'Hospitality', 'الضيافة'],
  ['tags', 'Events', 'الفعاليات'],
] as const
export const referenceSeed = referenceNames.map(([group, name, ar], id): Reference => ({
  id,
  name,
  ar,
  group,
  archived: false,
}))

export function adminPeople(data: Data): Member[] {
  return (data.adminExtra?.members ?? seedMembers).map((member) =>
    member.id === 0 ? { ...member, state: data.delegateEnabled ? 'active' : 'revoked' } : member,
  )
}

const areas = [
  ...branches,
  ['Hawally', 'حولي'],
  ['Mishref', 'مشرف'],
  ['Jabriya', 'الجابرية'],
  ['Shamiya', 'الشامية'],
] as const

export function storesFor(data: Data, org: number): Entry[] {
  if (data.adminExtra?.stores[org]) return data.adminExtra.stores[org]
  if (org >= rootId) return []
  const location = orgs[org]
  if (location.parent !== rootId && location.name.includes(' · ')) {
    return [{ id: 0, name: location.name.split(' · ')[1], ar: location.ar.split(' · ')[1], archived: false }]
  }
  const start = org < 2 ? 0 : org % areas.length
  return Array.from({ length: org < 2 ? 2 : 1 + (org % 3) }, (_, id) => {
    const [name, ar] = areas[(start + id) % areas.length]
    return { id, name, ar, archived: false }
  })
}

export function ensureAdmin(d: Data): AdminExtra {
  return (d.adminExtra ??= {
    organizations: [],
    stores: {},
    members: seedMembers.map((m) => ({ ...m })),
    catalogue: referenceSeed.map((r) => ({ ...r })),
    triage: {},
  })
}

// The editor can delegate only the three scopes below. Administrative and
// financial permissions are intentionally absent from this catalogue.
export function permissions(scope: Scope, t: T) {
  return [
    [t('View store directory', 'عرض دليل الفروع'), true],
    [t('Draft staffing requests', 'إعداد طلبات التوظيف'), scope === 'delegate'],
    [t('Prepare timesheets', 'إعداد كشوف الدوام'), scope === 'delegate'],
    [t('Approve hours at own store', 'اعتماد ساعات الفرع المحدد'), scope === 'manager'],
    [t('View billing', 'عرض الفواتير'), false],
    [t('Approve payroll', 'اعتماد الرواتب'), false],
  ] as const
}

// Apply only the exact membership previewed by the operator. Never convert a
// cancelled invitation into an active grant through the restore action.
export function changeAccess(draft: Data, expected: Member, reason: string) {
  const current = adminPeople(draft)[expected.id]
  if (
    !current ||
    !reason.trim() ||
    current.cancelledInvitation ||
    current.state !== expected.state ||
    current.org !== expected.org ||
    current.store !== expected.store ||
    current.scope !== expected.scope ||
    current.name !== expected.name ||
    current.ar !== expected.ar
  )
    return
  const target = ensureAdmin(draft).members[current.id]
  if (current.state === 'pending') target.cancelledInvitation = true
  target.state = current.state === 'revoked' ? 'active' : 'revoked'
  if (current.id === 0) draft.delegateEnabled = target.state === 'active'
}

export function createInvitation(draft: Data, name: string, org: number, scope: Scope, store: number | null) {
  const label = name.trim()
  if (label.length < 2 || org === rootId || !adminOrgs(draft)[org]) return
  if (
    scope === 'member' ? store !== null : store === null || !storesFor(draft, org).some((s) => s.id === store)
  )
    return
  const active = adminPeople(draft).filter((m) => m.org === org && m.state !== 'revoked')
  if (hasName(active, label, label)) return
  const members = ensureAdmin(draft).members
  members.push({ id: members.length, org, name: label, ar: label, scope, store, state: 'pending' })
}
