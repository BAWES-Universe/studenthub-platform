import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useRouterState } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  Bell,
  BookOpen,
  Building2,
  Check,
  ChevronsUpDown,
  Ellipsis,
  FlaskConical,
  Languages,
  LogOut,
  Moon,
  PanelLeft,
  Search,
  ShieldAlert,
  Sparkles,
  Sun,
  UserRound,
} from 'lucide-react'
import { FixtureAdapter } from './adapter'
import { type Data, type Role, type T, branches, makeJob, orgs, roles } from './model'
import { HubContext, type Hub } from './hub'
import { Avatar, Button, Empty, Inspector, Logo, Modal, Notice, Row } from './ui'
import { pages, actors, navigation, roleNames, destination } from './navigation'
import { Assistant } from './Assistant'
import { Palette } from './Palette'
import { applyOnce } from './candidateActions'
import Candidate from './Candidate'
import Employer from './Employer'
import Staff from './Staff'
import Admin from './Admin'
import Payroll from './Payroll'
import Billing from './Billing'

type Overlay = 'preview' | 'command' | 'account' | 'assistant' | 'notify' | 'workspace' | 'more' | 'help' | ''
type Access = 'active' | 'login' | 'expired' | 'choose' | 'empty' | 'revoked' | 'foreign'
const adapter = new FixtureAdapter()
const pagesFor = (role: Role, screen: string) => {
  if (screen === 'invoices' || role === 'billing') return Billing
  if (role === 'admin') return Admin
  if (role === 'worker') return Candidate
  if (role === 'payroll' || role === 'approver') return Payroll
  if (role === 'owner' || role === 'delegate') return Employer
  return Staff
}
function Wordmark() {
  return (
    <span className="brand-lockup" aria-label="StudentHub">
      <svg viewBox="0 0 38 38" aria-hidden="true">
        <rect x="1" y="1" width="36" height="36" rx="12" fill="#1d684c" />
        <path d="M30 13 17 20l-8-4 13-7z" fill="#e2ff75" />
        <path d="M8 17l8 4 14-7-2 6-12 6-8-4z" fill="#fff" />
        <path d="m9 24 7 4 11-6-2 4-9 5-6-3z" fill="#b7d7c4" />
      </svg>
      <img alt="StudentHub" src="./studenthub.svg" />
    </span>
  )
}
const en: T = (en) => en,
  arText: T = (_, ar) => ar
const money = (amount: number) =>
  new Intl.NumberFormat('en-GB', { minimumFractionDigits: 3, maximumFractionDigits: 3 }).format(
    amount / 1000,
  ) + ' KWD'
const counters = (d: Data) =>
  ({
    applications:
      d.jobs.filter((j) => j.mine && j.stage === 'offered').length +
      d.loop.invitations.filter((i) => i.status === 'sent' || i.status === 'seen').length,
    mypay: d.jobs.filter((j) => j.mine && j.late && !['paid', 'reconciled'].includes(j.pay)).length,
    applicants: d.jobs.filter((j) => j.stage === 'applied').length,
    corrections: d.jobs.filter((j) => j.shift === 'correction').length,
    time: d.jobs.filter((j) => j.shift === 'submitted').length,
    runs: d.jobs.filter((j) => j.pay === 'prepared').length,
    disputes: d.jobs.filter((j) => j.invoice === 'disputed').length,
  }) as Record<string, number>
function focusable() {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null
}
type Anchor = { node: HTMLElement | null; top: number; screen: string }
function pathFor(page: string, id?: string) {
  return '/' + page + (id ? '/' + encodeURIComponent(id) : '')
}

export default function App() {
  const router = useRouter(),
    qc = useQueryClient()
  const path = useRouterState({ select: (s) => s.location.pathname })
  const searchStr = useRouterState({ select: (s) => s.location.searchStr })
  const [, slug, rawId] = path.split('/')
  const [role, setRole] = useState<Role>('worker')
  const [access, setAccess] = useState<Access>(() => (slug === 'jobs' ? 'login' : 'active'))
  const [ar, setAr] = useState(false),
    [dark, setDark] = useState(false),
    [compact, setCompact] = useState(false)
  const [overlay, setOverlay] = useState<Overlay>(''),
    [fault, setFault] = useState<'now' | 'armed' | 'off'>('off')
  const [toast, setToast] = useState(''),
    [epoch, bump] = useState(0)
  const scroll = useRef<HTMLElement>(null),
    restore = useRef<Anchor | null>(null),
    origin = useRef<Anchor | null>(null)
  const [unread, setUnread] = useState(true),
    [other, setOther] = useState(false)
  const [revision, rev] = useState(0)
  const t = ar ? arText : en,
    nav = navigation(t),
    names = roleNames(t)
  const choices = pages[role],
    start = choices[0],
    screen = slug === 'jobs' ? 'discover' : slug || start
  const detail = rawId || ''
  const key = ['projection', role, revision]
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => adapter.read(role),
    initialData: () => adapter.read(role),
  })
  const person =
    role === 'recruiter' && data.recruiterSeat === 'yousef'
      ? t('Yousef Ali', 'يوسف علي')
      : t(...(actors[role] as [string, string]))
  const work = data.jobs.find((j) => j.id === data.active) ?? data.jobs[0] ?? makeJob(0)
  const counts = useMemo(() => counters(data), [data])
  const company = role === 'owner' || role === 'delegate',
    branch = branches[data.branch],
    org = orgs[data.org]
  const blocked = role === 'delegate' && !data.delegateEnabled
  const denied = blocked || !choices.includes(screen)
  const known =
    data.jobs.some((j) => j.id === detail) ||
    data.loop.people.some((p) => p.id === detail) ||
    data.loop.invitations.some((i) => i.id === detail) ||
    data.loop.contracts.some((c) => c.id === detail)
  const missing = !!detail && (screen === 'profile' || (role !== 'admin' && !known))
  const ready = access === 'active' && !denied,
    openPane = ready && !!detail
  // Keep the origin mounted while a result from another queue is being inspected.
  const prior = detail && restore.current?.screen
  const screens = prior && prior !== screen ? [prior, screen] : [screen]
  function workspace(page: string) {
    const Domain = pagesFor(role, page)
    const active = page === screen
    return (
      <div key={role + page + epoch} hidden={!active}>
        <HubContext.Provider value={active ? hub : { ...hub, screen: page, detail: '' }}>
          {(!active || !missing) && <Domain />}
        </HubContext.Provider>
      </div>
    )
  }
  const actorScope = company ? t(org.name, org.ar) + ' · ' + t(branch[0], branch[1]) : names[role]
  const dismiss = () => setOverlay('')
  const modal = (kind: Overlay) => {
    if (!overlay) origin.current = { node: focusable(), top: scroll.current?.scrollTop ?? 0, screen }
    setOverlay(kind)
  }
  const notify = (value: string) => {
    setToast(value)
    setUnread(true)
  }
  const reload = () => {
    rev((x) => x + 1)
  }
  function mutate(message: string, recipe: (draft: Data) => void) {
    if (!ready || missing || fault === 'now') return false
    if (fault === 'armed') {
      setFault('now')
      return false
    }
    if (!adapter.write(role, person, message, recipe)) {
      notify(
        t('No changes. Check the current state and permissions.', 'لم يتغيّر شيء. تحقّق من الحالة والصلاحيات.'),
      )
      return false
    }
    qc.setQueryData(key, adapter.read(role))
    notify(message)
    return true
  }
  const go = (target: string, id = '') => {
    if (id && !detail && !restore.current)
      restore.current =
        overlay && origin.current
          ? origin.current
          : { node: focusable(), top: scroll.current?.scrollTop ?? 0, screen }
    if (!id) restore.current = null
    dismiss()
    const next = pathFor(target, id) + (target === screen ? searchStr : '')
    if (path + searchStr !== next) {
      if (id && detail) router.history.replace(next)
      else router.history.push(next)
    }
  }
  const open = (id: string) => go(screen, id)
  const close = () => {
    const dest = restore.current?.screen || screen
    router.history.replace(pathFor(dest) + (dest === screen ? searchStr : ''))
  }
  function enter(
    r: Role,
    state: Access = 'active',
    target = pages[r][0],
    id = '',
    organization = 0,
    unit = 0,
    seat: 'mariam' | 'yousef' = 'mariam',
  ) {
    setFault('off')
    adapter.setSeat(seat)
    setToast('')
    setRole(r)
    setAccess(state)
    dismiss()
    setUnread(true)
    restore.current = null
    origin.current = null
    if (r === 'owner' || r === 'delegate') adapter.switchBranch(organization, unit)
    reload()
    bump((x) => x + 1)
    router.history.replace(pathFor(target, id))
  }
  function scenario(kind: string) {
    switch (kind) {
      case 'normal':
        return enter('owner', 'login')
      case 'direct':
        return enter('worker', 'login', 'jobs', 'R-1042')
      case 'choices':
        return enter('owner', 'choose')
      case 'none':
        return enter('worker', 'empty')
      case 'foreign':
        return enter('owner', 'foreign')
      case 'revoked':
        return enter(role, 'revoked')
      case 'unassigned':
        return enter('recruiter', 'active', 'requests', 'R-1040')
      case 'forbidden':
        return enter('delegate', 'active', 'invoices')
      case 'expired':
        dismiss()
        setAccess('expired')
        return
      case 'outage':
        dismiss()
        setFault('now')
        return
      case 'arm':
        dismiss()
        setFault('armed')
        return
      case 'repeat': {
        const row = adapter.read('worker').jobs.find((j) => j.mine && j.stage === 'applied')
        if (!row) {
          dismiss()
          notify(t('No submitted applications to repeat', 'لا توجد طلبات مقدّمة لتكرارها'))
          return
        }
        let result = ''
        adapter.scenario((d) => {
          result = applyOnce(d, row.id, false)
        })
        enter('worker', 'active', 'applications', row.id)
        if (result === 'duplicate')
          notify(
            t('Already applied · one application kept', 'سبق التقديم · تم الاحتفاظ بطلب واحد') +
              ' · ' +
              row.id,
          )
        return
      }
      case 'reset':
        adapter.reset()
        return enter('worker')
      default:
        if (kind === 'ready' || kind === 'missing' || kind === 'offline') {
          adapter.scenario((d) => {
            d.document = kind
          })
          enter('worker', 'active', 'profile')
        }
    }
  }
  const hub: Hub = { role, screen, detail, ar, t, go, open, close, mutate, notify, data, work, money, person }
  useLayoutEffect(() => {
    document.documentElement.lang = ar ? 'ar' : 'en'
    document.documentElement.dir = ar ? 'rtl' : 'ltr'
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.title = (ready ? nav[screen]?.[0] || 'StudentHub' : t('Account', 'الحساب')) + ' · StudentHub'
  }, [ar, dark, screen, ready, t, nav])
  useLayoutEffect(() => {
    if (detail && scroll.current) {
      // Column reflow changes item heights when a split pane opens. Anchor the result
      // on screen without overwriting the saved, full-width scroll position.
      const result = Array.from(scroll.current.querySelectorAll<HTMLElement>('[data-row]')).find(
        (el) => el.dataset.row === detail && el.getClientRects().length,
      )
      if (result) {
        const bounds = result.getBoundingClientRect(),
          view = scroll.current.getBoundingClientRect()
        if (bounds.top < view.top || bounds.bottom > view.bottom) result.scrollIntoView({ block: 'center' })
      }
    }
    if (!detail && restore.current) {
      const { node, top } = restore.current
      restore.current = null
      if (scroll.current) scroll.current.scrollTop = top
      if (node?.isConnected) node.focus({ preventScroll: true })
      else scroll.current?.focus({ preventScroll: true })
    } else if (!detail && scroll.current) scroll.current.scrollTop = 0
  }, [detail, screen, epoch])
  useEffect(() => {
    if (!toast) return
    const handle = setTimeout(() => setToast(''), 3600)
    return () => clearTimeout(handle)
  }, [toast])
  useEffect(() => {
    const keyboard = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if (!ready || e.defaultPrevented) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        modal('command')
        return
      }
      if (e.key === 'Escape' && detail) {
        e.preventDefault()
        close()
        return
      }
      if (
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        (e.target instanceof HTMLElement && e.target.closest('input,select,textarea,[contenteditable=true]'))
      )
        return
      if (e.key === '?') {
        modal('help')
        return
      }
      if (['j', 'k'].includes(e.key.toLowerCase()) && !detail) {
        const list = Array.from(document.querySelectorAll<HTMLElement>('main [data-row]')).filter(
          (x) => x.getClientRects().length && !x.hasAttribute('disabled'),
        )
        const dir = e.key.toLowerCase() === 'j' ? 1 : -1
        const i = list.findIndex((x) => x === document.activeElement)
        const next =
          list[i < 0 ? (dir === 1 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, i + dir))]
        if (next) {
          e.preventDefault()
          next.focus({ preventScroll: true })
          next.scrollIntoView({ block: 'nearest' })
        }
      }
    }
    window.addEventListener('keydown', keyboard)
    return () => window.removeEventListener('keydown', keyboard)
  })
  const [phone, setPhone] = useState(() => matchMedia('(max-width: 820px)').matches)
  useEffect(() => {
    const m = matchMedia('(max-width: 820px)')
    const update = () => setPhone(m.matches)
    m.addEventListener('change', update)
    return () => m.removeEventListener('change', update)
  }, [])
  const navButton = (k: string) => {
    const [label, Icon] = nav[k]
    return (
      <button
        type="button"
        key={k}
        aria-label={label}
        title={label}
        data-screen={k}
        aria-current={screen === k ? 'page' : undefined}
        onClick={() => go(k)}
      >
        <Icon />
        <span>
          {phone && k === 'reference'
            ? t('Reference', 'المراجع')
            : phone && k === 'applications'
              ? t('Applied', 'طلباتي')
              : phone && k === 'time'
                ? t('Hours', 'الساعات')
                : label}
        </span>
        {!!counts[k] && <b>{counts[k]}</b>}
      </button>
    )
  }
  const language = (
    <Button
      size="icon"
      variant="quiet"
      aria-label={t('العربية', 'English')}
      title={t('العربية', 'English')}
      onClick={() => setAr(!ar)}
    >
      <Languages />
    </Button>
  )
  const theme = (
    <Button
      size="icon"
      variant="quiet"
      aria-label={dark ? t('Light mode', 'المظهر الفاتح') : t('Dark mode', 'المظهر الداكن')}
      title={dark ? t('Light mode', 'المظهر الفاتح') : t('Dark mode', 'المظهر الداكن')}
      onClick={() => setDark(!dark)}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  )
  const dock = (
    <button
      type="button"
      className="preview-toggle"
      onClick={() => modal('preview')}
      title={t('Preview controls', 'إعدادات المعاينة')}
      aria-label={t('Preview controls', 'إعدادات المعاينة')}
      data-preview=""
    >
      <FlaskConical size={15} />
      <span>{t('Preview', 'معاينة')}</span>
    </button>
  )
  const scenarioList: [string, string][] = [
    ['normal', t('Ordinary sign-in', 'الدخول العادي')],
    ['direct', t('Direct job link', 'رابط وظيفة مباشر')],
    ['choices', t('Multiple companies', 'عدة شركات')],
    ['none', t('No grants', 'بلا صلاحيات')],
    ['foreign', t('Foreign context', 'مؤسسة أخرى')],
    ['revoked', t('Access revoked', 'سحب الصلاحية')],
    ['unassigned', t('Unassigned recruiter', 'مسؤول غير مكلّف')],
    ['forbidden', t('Delegate billing denial', 'رفض دخول المندوب للفوترة')],
    ['expired', t('Expired session', 'انتهاء الجلسة')],
    ['outage', t('Temporary outage', 'تعطّل مؤقت')],
    ['arm', t('Fail next save', 'فشل الحفظ التالي')],
    ['repeat', t('Repeat application', 'تكرار التقديم')],
    ['missing', t('Missing document', 'مستند ناقص')],
    ['offline', t('Documents offline', 'خدمة المستندات متوقفة')],
    ['ready', t('Documents available', 'المستندات متاحة')],
  ]
  const companyList = (role === 'owner' ? [0, 1] : [0]).flatMap((i) =>
    (role === 'owner' ? [0, 1] : [0]).map((b) => (
      <Row
        key={i + '-' + b}
        id={'unit-' + i + '-' + b}
        title={t(orgs[i].name, orgs[i].ar)}
        sub={t(branches[b][0], branches[b][1])}
        start={<Logo n={i} />}
        end={access === 'active' && data.org === i && data.branch === b ? <Check size={16} /> : undefined}
        onClick={() => enter(role, 'active', 'hiring', '', i, b)}
      />
    )),
  )
  const notices = data.jobs
    .filter((j) =>
      role === 'worker'
        ? j.mine && (j.stage === 'offered' || j.late || j.id === data.active)
        : role === 'recruiter'
          ? j.stage === 'applied'
          : role === 'ops'
            ? j.shift === 'approved' || j.shift === 'correction'
            : role === 'support'
              ? j.support === 'open'
              : role === 'owner' || role === 'delegate'
                ? j.shift === 'submitted' || j.stage === 'applied'
                : role === 'billing'
                  ? j.overdue
                  : role === 'approver'
                    ? j.pay === 'prepared'
                    : j.pay === 'failed',
    )
    .slice(0, 6)
  const accountButton = (
    <button className="user" aria-label={t('My account', 'حسابي')} onClick={() => modal('account')}>
      <Avatar name={person} />
      <span className="user-name">
        {person}
        <small>{names[role]}</small>
      </span>
      <ChevronsUpDown size={16} />
    </button>
  )
  const userHome = access === 'login' || access === 'expired'
  const jobPublic =
    slug === 'jobs' && role === 'worker'
      ? data.jobs.find((j) => j.id === detail && j.stage === 'none')
      : undefined
  const forbidden = access === 'revoked' || access === 'foreign' || (access === 'active' && denied)
  const caseTitle = userHome
    ? access === 'expired'
      ? t('Your session expired', 'انتهت الجلسة')
      : t('Welcome to StudentHub', 'أهلًا بك في ستودنت هب')
    : access === 'choose'
      ? t('Choose a workspace', 'اختر مساحة العمل')
      : access === 'empty'
        ? t('No workspaces yet', 'لا توجد مساحات عمل بعد')
        : t('Access unavailable', 'تعذّر الوصول')
  return (
    <HubContext.Provider value={hub}>
      <div
        className={'frame ' + (compact ? 'narrow ' : '') + (openPane ? 'inspecting' : '')}
        inert={phone && openPane}
      >
        {ready ? (
          <>
            <aside className="rail">
              <div className="rail-head">
                <Wordmark />
                <Button
                  variant="quiet"
                  size="icon"
                  aria-label={t('Toggle sidebar', 'تبديل الشريط الجانبي')}
                  onClick={() => setCompact(!compact)}
                >
                  <PanelLeft />
                </Button>
              </div>
              <button
                className="context-trigger"
                onClick={() => modal('workspace')}
                aria-label={t('Switch workspace', 'تبديل مساحة العمل')}
              >
                {company ? (
                  <Logo n={data.org} />
                ) : (
                  <span className="workspace-symbol">
                    <Building2 size={19} />
                  </span>
                )}
                <span>{actorScope}</span>
                <ChevronsUpDown size={15} />
              </button>
              <nav aria-label={t('Workspace', 'مساحة العمل')}>{choices.map(navButton)}</nav>
              <div className="foot-tools">
                <button onClick={() => modal('help')} aria-label={t('Shortcuts', 'الاختصارات')}>
                  <BookOpen size={18} />
                  <span>{t('Shortcuts', 'الاختصارات')}</span>
                  <kbd>?</kbd>
                </button>
                {accountButton}
              </div>
            </aside>
            <div className="body-col">
              <header className="bar">
                <div className="phone-brand">
                  <Wordmark />
                </div>
                <button
                  className="jump"
                  aria-label={t('Search or jump to…', 'ابحث أو انتقل إلى…')}
                  onClick={() => modal('command')}
                >
                  <Search size={18} />
                  <span>{t('Search or jump to…', 'ابحث أو انتقل إلى…')}</span>
                  <kbd>⌘ K</kbd>
                </button>
                <div className="toolbar">
                  {dock}
                  <div className="desktop-tools">
                    {language}
                    {theme}
                  </div>
                  <Button
                    size="icon"
                    variant="quiet"
                    aria-label={t('Notifications', 'التنبيهات')}
                    onClick={() => {
                      modal('notify')
                      setUnread(false)
                    }}
                  >
                    <Bell />
                    {unread && <i className="dot" />}
                  </Button>
                  <Button
                    variant="secondary"
                    className="assistant-button"
                    aria-label={t('Assistant', 'المساعد')}
                    onClick={() => modal('assistant')}
                  >
                    <Sparkles />
                    <span>{t('Sadu', 'سدو')}</span>
                  </Button>
                  <div className="mobile-user">{accountButton}</div>
                </div>
              </header>
              <main ref={scroll} tabIndex={-1} id="main" key={epoch}>
                {screens.map(workspace)}
              </main>
              <nav className="bottom">
                {choices.slice(0, choices.length > 5 ? 4 : 5).map(navButton)}
                {choices.length > 5 && (
                  <button onClick={() => modal('more')}>
                    <Ellipsis />
                    <span>{t('More', 'المزيد')}</span>
                  </button>
                )}
              </nav>
            </div>
          </>
        ) : (
          <div className="entrance">
            <header className="between">
              <Wordmark />
              <div className="line">
                {dock}
                {language}
                {theme}
              </div>
            </header>
            <section className="auth stack">
              <span className="workspace-symbol">{forbidden ? <ShieldAlert /> : <Building2 />}</span>
              {forbidden && <bdi className="kicker">403</bdi>}
              {access === 'expired' && <bdi className="kicker">401</bdi>}
              <h1>{caseTitle}</h1>
              {jobPublic && (
                <div className="tight">
                  <h2>{t(jobPublic.title, jobPublic.titleAr)}</h2>
                  <span>
                    {t(jobPublic.company, jobPublic.companyAr)} ·{' '}
                    {t(jobPublic.location, jobPublic.locationAr)}
                  </span>
                  <bdi>
                    {money(jobPublic.rate)}
                    {t('/hr', ' للساعة')} · {jobPublic.date} · {jobPublic.start} – {jobPublic.end}
                  </bdi>
                </div>
              )}
              {access === 'choose' ? (
                <>
                  <p>{t('Choose one company and store to continue.', 'اختر شركة وفرعًا للمتابعة.')}</p>
                  {companyList}
                </>
              ) : userHome ? (
                <>
                  <div className="line">
                    <Avatar name={person} />
                    <b>{person}</b>
                  </div>
                  <Button
                    onClick={() => {
                      setAccess('active')
                      if (slug === 'jobs') router.history.replace(pathFor('discover', detail))
                    }}
                  >
                    {access === 'expired'
                      ? t('Sign in again', 'الدخول مجددًا')
                      : jobPublic
                        ? t('Sign in to apply', 'سجّل الدخول للتقديم')
                        : t('Sign in', 'تسجيل الدخول')}
                    <ArrowRight className="flip" />
                  </Button>
                </>
              ) : access === 'empty' ? (
                <>
                  <p>
                    {t(
                      'Your account has no work access. Ask your organization to invite you.',
                      'لا يملك حسابك صلاحية عمل. اطلب دعوة من مؤسستك.',
                    )}
                  </p>
                  <Button onClick={() => modal('account')}>{t('My account', 'حسابي')}</Button>
                </>
              ) : (
                <>
                  <p>
                    {t(
                      'This workspace or action is outside your current access.',
                      'هذه المساحة أو العملية خارج نطاق صلاحياتك الحالية.',
                    )}
                  </p>
                  <Button
                    onClick={() => (access === 'revoked' || blocked ? setAccess('empty') : enter(role))}
                  >
                    {t('Return to my account', 'العودة إلى حسابي')}
                  </Button>
                </>
              )}
            </section>
          </div>
        )}
      </div>
      {missing && ready && (
        <Inspector title={t('Record unavailable', 'السجلّ غير متاح')}>
          <Empty
            title="404"
            text={t(
              'Check the link or return to your authorized work.',
              'تحقّق من الرابط أو عُد إلى مهامك المتاحة.',
            )}
            action={<Button onClick={close}>{t('Return to queue', 'العودة إلى القائمة')}</Button>}
          />
        </Inspector>
      )}
      {overlay === 'command' && <Palette dismiss={dismiss} switcher={() => modal('workspace')} />}
      {overlay === 'assistant' && <Assistant dismiss={dismiss} />}
      {overlay === 'more' && (
        <Modal title={t('More', 'المزيد')} onClose={dismiss}>
          <nav className="more-nav">{choices.map(navButton)}</nav>
        </Modal>
      )}
      {overlay === 'help' && (
        <Modal title={t('Keyboard shortcuts', 'اختصارات لوحة المفاتيح')} onClose={dismiss}>
          {[
            ['⌘ / Ctrl + K', t('Search everything you can access', 'بحث ضمن صلاحياتك')],
            ['J / K', t('Next or previous row', 'السجلّ التالي أو السابق')],
            ['Enter', t('Inspect a record', 'فتح التفاصيل')],
            ['Esc', t('Return to your place', 'العودة إلى موضعك')],
          ].map(([key, h]) => (
            <div className="between" key={key}>
              <span>{h}</span>
              <kbd>{key}</kbd>
            </div>
          ))}
        </Modal>
      )}
      {overlay === 'workspace' && (
        <Modal title={t('Your workspaces', 'مساحات عملك')} onClose={dismiss}>
          {company ? (
            <div className="list">{companyList}</div>
          ) : (
            <Row
              id="self"
              title={names[role]}
              start={<Avatar name={person} />}
              sub={person}
              end={<Check />}
            />
          )}
          <p>
            {t(
              'Switching replaces your current workspace and its permissions.',
              'عند التبديل تتغيّر المساحة وصلاحياتها بالكامل.',
            )}
          </p>
        </Modal>
      )}
      {overlay === 'account' && (
        <Modal title={t('My account', 'حسابي')} onClose={dismiss}>
          <div className="line">
            <Avatar name={person} />
            <b>{person}</b>
          </div>
          {ready && (
            <>
              {role === 'worker' && (
                <Button variant="secondary" onClick={() => go('profile')}>
                  <UserRound />
                  {t('My profile', 'ملفي الشخصي')}
                </Button>
              )}
              <Button variant="secondary" onClick={() => modal('workspace')}>
                <Building2 />
                {actorScope}
              </Button>
            </>
          )}
          <div className="between">
            <span>{t('Language', 'اللغة')}</span>
            <Button variant="secondary" onClick={() => setAr(!ar)}>
              {t('العربية', 'English')}
            </Button>
          </div>
          <div className="between">
            <span>{t('Appearance', 'المظهر')}</span>
            {theme}
          </div>
          {ready && (
            <Button
              variant="quiet"
              onClick={() => {
                dismiss()
                setAccess('login')
                setToast('')
              }}
            >
              <LogOut />
              {t('Sign out', 'تسجيل الخروج')}
            </Button>
          )}
        </Modal>
      )}
      {overlay === 'notify' && (
        <Modal title={t('Notifications', 'التنبيهات')} onClose={dismiss}>
          {data.audit.slice(0, 3).map((e) => (
            <Row
              key={e.id}
              id={e.id}
              title={e.message}
              sub={e.time}
              onClick={
                e.job
                  ? () => {
                      const j = data.jobs.find((j) => j.id === e.job)
                      if (j) go(destination(role, j, screen), j.id)
                    }
                  : undefined
              }
            />
          ))}
          {notices.length > 0 && (
            <div className="list">
              <div className="kicker">{t('Needs attention', 'بحاجة إلى متابعة')}</div>
              {notices.map((j) => (
                <Row
                  key={j.id}
                  id={j.id}
                  start={<Logo n={j.org} />}
                  title={t(j.title, j.titleAr)}
                  sub={j.id + ' · ' + t(j.company, j.companyAr)}
                  onClick={() => go(destination(role, j, screen), j.id)}
                />
              ))}
            </div>
          )}
          {!notices.length && !data.audit.length && (
            <Empty title={t('You’re caught up', 'اطّلعت على كل المستجدات')} />
          )}
        </Modal>
      )}
      {overlay === 'preview' && (
        <Modal title={t('Preview controls', 'إعدادات المعاينة')} onClose={dismiss}>
          <div className="between">
            <span className="muted small">
              {t('Synthetic data · Switch test accounts', 'بيانات تجريبية · تبديل الحساب')}
            </span>
            <div className="line">
              {language}
              {theme}
            </div>
          </div>
          <div className="persona-grid">
            {roles.map((r) => (
              <button
                key={r}
                data-role={r}
                type="button"
                aria-pressed={r === role && ready && data.recruiterSeat !== 'yousef'}
                onClick={() => enter(r)}
              >
                <Avatar name={t(actors[r][0], actors[r][1])} />
                <span>{names[r]}</span>
              </button>
            ))}
            <button
              type="button"
              data-role="yousef"
              aria-pressed={role === 'recruiter' && data.recruiterSeat === 'yousef' && ready}
              onClick={() => enter('recruiter', 'active', 'pool', '', 0, 0, 'yousef')}
            >
              <Avatar name={t('Yousef Ali', 'يوسف علي')} />
              <span>{t('Yousef · cover', 'يوسف · تغطية')}</span>
            </button>
          </div>
          <Button variant="secondary" onClick={() => setOther(!other)}>
            {t('Entry, errors and exceptions', 'حالات الدخول والأخطاء والاستثناءات')}
            <ChevronsUpDown />
          </Button>
          {other && (
            <div className="scenario-grid">
              {scenarioList.map(([id, label]) => (
                <Button key={id} data-case={id} variant="secondary" size="sm" onClick={() => scenario(id)}>
                  {label}
                </Button>
              ))}
            </div>
          )}
          <Button variant="quiet" onClick={() => scenario('reset')}>
            {t('Reset all examples', 'إعادة ضبط الأمثلة')}
          </Button>
        </Modal>
      )}
      {fault === 'armed' && (
        <div className="toast" role="status">
          {t('Next save will fail once', 'ستفشل محاولة الحفظ التالية مرة واحدة')}
        </div>
      )}
      {fault === 'now' && (
        <Modal
          title={t('Service unavailable', 'الخدمة غير متاحة')}
          onClose={() => setFault('off')}
          actions={<Button onClick={() => setFault('off')}>{t('Try again', 'إعادة المحاولة')}</Button>}
        >
          <Notice tone="warn" title="503">
            {t(
              'Your edits are still here. Retry, then confirm the save. Nothing was submitted.',
              'ما زالت تعديلاتك محفوظة هنا. حاول مجددًا ثم أكّد الحفظ. لم يُرسَل شيء.',
            )}
          </Notice>
        </Modal>
      )}
      {toast && ready && (
        <div className="toast" role="status">
          <Check size={16} />
          {toast}
        </div>
      )}
    </HubContext.Provider>
  )
}
