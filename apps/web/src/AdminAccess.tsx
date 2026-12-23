import { useState } from 'react'
import {
  Check,
  CircleSlash,
  CornerDownRight,
  MailPlus,
  Search,
  ShieldCheck,
  UserRoundPlus,
  X,
} from 'lucide-react'
import { useHub } from './hub'
import {
  Avatar,
  Button,
  Empty,
  Field,
  Inspector,
  KV,
  Modal,
  Notice,
  Page,
  Panel,
  Pill,
  Row,
  Tabs,
} from './ui'
import {
  adminOrgs,
  adminPeople,
  createInvitation,
  changeAccess,
  hasName,
  localeName,
  matches,
  memberCode,
  orgCode,
  permissions,
  rootId,
  scopeName,
  storesFor,
  type Member,
  type Scope,
} from './adminData'
import type { T } from './model'

const scopes = ['member', 'delegate', 'manager'] as const
const stateLabel = (state: Member['state'], t: T) =>
  ({
    active: t('Active', 'سارية'),
    pending: t('Invited', 'بانتظار القبول'),
    revoked: t('Revoked', 'ملغاة'),
  })[state]

function Membership({ member: m }: { member: Member }) {
  const { t } = useHub()
  return (
    <Pill tone={m.state === 'active' ? 'good' : m.state === 'pending' ? 'warn' : 'neutral'}>
      {m.cancelledInvitation ? t('Cancelled', 'ملغاة') : stateLabel(m.state, t)}
    </Pill>
  )
}

function ScopeReview({ scope, active = true }: { scope: Scope; active?: boolean }) {
  const { t } = useHub()
  const rows = permissions(scope, t)
  const reason = {
    delegate: t(
      'Delegates prepare work for review. Only an authorized approver can sign off on hours. Billing requires separate access.',
      'يُعدّ المندوب الطلبات وكشوف الدوام للمراجعة. يتولّى الاعتماد شخص مخوّل بذلك، وتتطلّب الفواتير صلاحية منفصلة.',
    ),
    manager: t(
      'A manager approves time for one store only. Other locations and billing remain private.',
      'يعتمد المدير الدوام لفرع واحد. لا يمكنه الاطّلاع على بيانات الفروع الأخرى أو الفواتير.',
    ),
    member: t(
      'Members can browse stores. Preparing requests and approving time require additional permissions.',
      'يمكن للعضو تصفّح الفروع. يتطلّب إعداد الطلبات واعتماد الدوام صلاحيات إضافية.',
    ),
  }[scope]
  return (
    <div className="tight">
      {rows.map(([label, yes]) => (
        <div key={label} className="adPermission">
          <span>{label}</span>
          {yes && active ? (
            <span className="adAllow">
              <Check size={16} />
              {t('Allowed', 'مسموح')}
            </span>
          ) : (
            <span className="muted">
              <X size={16} />
              {t('Denied', 'غير مسموح')}
            </span>
          )}
        </div>
      ))}
      {active && <p className="small muted">{reason}</p>}
    </div>
  )
}

export function Invite({ org, onClose }: { org?: number; onClose: () => void }) {
  const { t, data, mutate, go } = useHub()
  const [name, setName] = useState('')
  const [orgId, setOrgId] = useState(org)
  const [scope, setScope] = useState<Scope>('delegate')
  const [store, setStore] = useState<number | null>(null)
  const [query, setQuery] = useState('')
  const [review, setReview] = useState(false)
  const organizations = adminOrgs(data)
  const selected = orgId !== undefined ? organizations[orgId] : undefined
  const branches = orgId !== undefined ? storesFor(data, orgId) : []
  const options = organizations
    .filter((o) => o.id !== rootId && matches(query, o.name, o.ar, orgCode(o.id)))
    .slice(0, 6)
  const members = adminPeople(data)
  const duplicate =
    !!name.trim() &&
    hasName(
      members.filter((m) => m.org === orgId && m.state !== 'revoked'),
      name.trim(),
      name.trim(),
    )
  const allowed =
    name.trim().length >= 2 && !duplicate && !!selected && (scope === 'member' || store !== null)
  function create() {
    if (!allowed || !selected || !review) return
    const label = [
      scopeName(scope, t),
      localeName(selected, t),
      store !== null ? localeName(branches[store], t) : '',
    ]
      .filter(Boolean)
      .join(' · ')
    if (
      mutate(t('Invitation prepared', 'أُعدّت الدعوة') + ' · ' + name.trim() + ' · ' + label, (d) => {
        createInvitation(d, name, selected.id, scope, store)
      })
    ) {
      onClose()
      go('people', 'person-' + members.length)
    }
  }
  return (
    <Modal
      title={review ? t('Check invitation', 'مراجعة الدعوة') : t('Invite someone', 'دعوة عضو')}
      onClose={onClose}
      actions={
        review ? (
          <>
            <Button variant="quiet" onClick={() => setReview(false)}>
              {t('Edit', 'تعديل')}
            </Button>
            <Button disabled={!allowed} onClick={create}>
              {t('Create invitation', 'إنشاء الدعوة')}
            </Button>
          </>
        ) : (
          <Button disabled={!allowed} onClick={() => setReview(true)}>
            {t('Review invitation', 'مراجعة الدعوة')}
          </Button>
        )
      }
    >
      {review && selected ? (
        <div className="stack">
          <div className="line">
            <Avatar name={name.trim()} />
            <strong>
              <bdi>{name}</bdi>
            </strong>
          </div>
          <KV label={t('Organization', 'المؤسسة')} value={localeName(selected, t)} />
          {store !== null && <KV label={t('Store', 'الفرع')} value={localeName(branches[store], t)} />}
          <KV label={t('Proposed role', 'الدور المقترح')} value={scopeName(scope, t)} />
          <ScopeReview scope={scope} />
          <Notice>
            {t(
              'This creates a pending invitation. No message is sent and no access is granted.',
              'ستُنشأ دعوة معلّقة دون إرسال رسالة أو منح صلاحيات.',
            )}
          </Notice>
        </div>
      ) : (
        <div className="stack adminScope">
          <Field label={t('Display name', 'اسم العرض')}>
            <input value={name} dir="auto" maxLength={60} onChange={(e) => setName(e.target.value)} />
          </Field>
          {duplicate && (
            <Notice tone="warn">
              {t(
                'A person with this name already has an invitation or access here. Check People first.',
                'يوجد عضو أو دعوة بهذا الاسم. راجع قائمة الأشخاص أولاً.',
              )}
            </Notice>
          )}
          {selected ? (
            <div className="adStore between">
              <strong>{localeName(selected, t)}</strong>
              {org === undefined && (
                <Button
                  variant="quiet"
                  size="sm"
                  onClick={() => {
                    setOrgId(undefined)
                    setStore(null)
                  }}
                >
                  {t('Change', 'تغيير')}
                </Button>
              )}
            </div>
          ) : (
            <div className="tight">
              <Field label={t('Choose organization', 'اختيار المؤسسة')}>
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('Search by name or ID', 'ابحث بالاسم أو الرقم')}
                />
              </Field>
              <div className="adChooser">
                {options.map((o) => (
                  <button key={o.id} onClick={() => setOrgId(o.id)}>
                    <span>{localeName(o, t)}</span>
                    <bdi>{orgCode(o.id)}</bdi>
                  </button>
                ))}
                {!options.length && (
                  <p className="small muted">{t('No matching organizations', 'لا توجد مؤسسات مطابقة')}</p>
                )}
              </div>
            </div>
          )}
          <Field label={t('Role', 'الدور')}>
            <select
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as Scope)
                setStore(null)
              }}
            >
              {scopes.map((s) => (
                <option key={s} value={s}>
                  {scopeName(s, t)}
                </option>
              ))}
            </select>
          </Field>
          {scope !== 'member' && selected && (
            <Field label={t('Store', 'الفرع')}>
              <select
                value={store ?? ''}
                onChange={(e) => setStore(e.target.value === '' ? null : Number(e.target.value))}
              >
                <option value="">
                  {branches.length
                    ? t('Choose one store', 'اختر فرعًا')
                    : t('Add a store to this organization first', 'أضف فرعًا للمؤسسة أولاً')}
                </option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {localeName(b, t)}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
      )}
    </Modal>
  )
}

function PersonDetail({ member: m }: { member: Member }) {
  const { t, data, go, mutate } = useHub()
  const [confirm, setConfirm] = useState(false)
  const [reason, setReason] = useState('')
  const [expanded, setExpanded] = useState(false)
  const org = adminOrgs(data)[m.org]
  const title = localeName(m, t)
  const enabled = m.state === 'active',
    restore = m.state === 'revoked'
  const action = enabled
    ? t('Revoke access', 'سحب الصلاحية')
    : restore
      ? t('Restore role', 'استعادة الدور')
      : t('Cancel invitation', 'إلغاء الدعوة')
  const explanation = enabled
    ? t(
        'This person will lose access through this role. Other roles stay unchanged.',
        'سيفقد هذا الشخص صلاحيات هذا الدور فقط. ستبقى الأدوار الأخرى كما هي.',
      )
    : restore
      ? t(
          'Review the exact permissions this person would regain for the organization below.',
          'راجع الصلاحيات التي سيستعيدها هذا الشخص في المؤسسة أدناه.',
        )
      : t('The invitation will close without granting access.', 'ستُلغى الدعوة دون منح أي صلاحية.')
  // Cancelled invitations must not be restored as active grants.
  const cancelled = restore && m.cancelledInvitation
  function commit() {
    if (!confirm || !reason.trim() || cancelled) return
    const receipt = [
      action,
      title,
      memberCode(m.id),
      scopeName(m.scope, t),
      orgCode(m.org),
      m.store !== null ? localeName(storesFor(data, m.org)[m.store], t) : '',
      reason.trim(),
    ]
      .filter(Boolean)
      .join(' · ')
    if (mutate(receipt, (draft) => changeAccess(draft, m, reason))) {
      setConfirm(false)
      setReason('')
      setExpanded(false)
    }
  }
  return (
    <Inspector title={title} sub={memberCode(m.id)}>
      <div className="stack adminScope">
        <div className="between">
          <div className="line">
            <Avatar name={title} />
            <strong>{scopeName(m.scope, t)}</strong>
          </div>
          <Membership member={m} />
        </div>
        <div className="adStore between">
          <span>{localeName(org, t)}</span>
          <Button size="sm" variant="quiet" onClick={() => go('organizations', 'org-' + m.org)}>
            {t('View organization', 'عرض المؤسسة')}
          </Button>
        </div>
        {m.store !== null && (
          <KV label={t('Store', 'الفرع')} value={localeName(storesFor(data, m.org)[m.store], t)} />
        )}
        {!enabled && (
          <Notice tone="warn">
            {cancelled
              ? t('Invitation cancelled. No access was granted.', 'أُلغيت الدعوة دون منح أي صلاحيات.')
              : restore
                ? t(
                    'Access was revoked. This role no longer permits any action.',
                    'سُحبت الصلاحية. لم يعد هذا الدور يسمح بأي إجراء.',
                  )
                : t(
                    'Invitation pending. There is no active access.',
                    'الدعوة بانتظار القبول. لا توجد صلاحيات سارية.',
                  )}
          </Notice>
        )}
        <strong>{t('Effective permissions', 'الصلاحيات السارية')}</strong>
        <ScopeReview scope={m.scope} active={enabled} />
        {!enabled && !cancelled && (
          <Button variant="secondary" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
            {expanded
              ? t('Hide role details', 'إخفاء تفاصيل الدور')
              : t('Preview role permissions', 'معاينة صلاحيات الدور')}
          </Button>
        )}
        {expanded && <ScopeReview scope={m.scope} />}
        {!cancelled && (
          <Button variant={restore ? 'secondary' : 'danger'} onClick={() => setConfirm(true)}>
            {restore ? <ShieldCheck size={16} /> : <CircleSlash size={16} />}
            {action}
          </Button>
        )}
        {confirm && (
          <Modal
            title={action}
            onClose={() => setConfirm(false)}
            actions={
              <Button variant={restore ? 'primary' : 'danger'} disabled={!reason.trim()} onClick={commit}>
                {t('Confirm', 'تأكيد')}
              </Button>
            }
          >
            <div className="stack">
              <Notice tone={restore ? 'info' : 'warn'}>{explanation}</Notice>
              <KV label={t('Person', 'الشخص')} value={title} />
              <KV label={t('Organization', 'المؤسسة')} value={localeName(org, t)} />
              <KV label={t('Role', 'الدور')} value={scopeName(m.scope, t)} />
              {m.store !== null && (
                <KV label={t('Store', 'الفرع')} value={localeName(storesFor(data, m.org)[m.store], t)} />
              )}
              {restore && <ScopeReview scope={m.scope} />}
              <Field label={t('Reason for the audit log', 'سبب التغيير في سجل التدقيق')}>
                <textarea
                  maxLength={140}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={2}
                />
              </Field>
            </div>
          </Modal>
        )}
      </div>
    </Inspector>
  )
}

export function AdminAccess() {
  const { data, t, screen, open, detail } = useHub()
  const members = adminPeople(data)
  const orgs = adminOrgs(data)
  const access = screen === 'access'
  const [tab, setTab] = useState(access ? 'pending' : 'all')
  const [term, setTerm] = useState('')
  const [inviting, setInviting] = useState(false)
  const [catalogue, setCatalogue] = useState<Scope>()
  const selected = /^person-\d+$/.test(detail) ? members[Number(detail.slice(7))] : undefined
  const filtered = members.filter((m) => {
    const o = orgs[m.org]
    return (
      (tab === 'all' || m.state === tab) &&
      matches(term, m.name, m.ar, memberCode(m.id), o.name, o.ar, scopeName(m.scope, t))
    )
  })
  return (
    <Page
      title={access ? t('Access & invitations', 'الصلاحيات والدعوات') : t('People', 'الأشخاص')}
      sub={
        access
          ? t('Review the scope of each role before granting access.', 'راجع نطاق كل دور قبل منح الصلاحيات.')
          : t('Review a person’s access within one organization.', 'راجع صلاحيات الشخص في مؤسسته.')
      }
      actions={
        <Button onClick={() => setInviting(true)}>
          <UserRoundPlus size={18} />
          {t('Invite', 'دعوة عضو')}
        </Button>
      }
    >
      <div className="stack adminScope">
        {access && (
          <div className="adRoles">
            {scopes.map((scope) => (
              <button key={scope} onClick={() => setCatalogue(scope)}>
                <ShieldCheck size={18} />
                <strong>{scopeName(scope, t)}</strong>
                <CornerDownRight size={16} />
              </button>
            ))}
          </div>
        )}
        <Panel>
          <div className="tight">
            <div className="adLookup">
              <Search size={18} />
              <input
                type="search"
                value={term}
                onChange={(e) => setTerm(e.target.value)}
                aria-label={t('Search people', 'البحث عن شخص')}
                placeholder={t('Name, role or organization', 'الاسم أو الدور أو المؤسسة')}
              />
            </div>
            <Tabs
              items={[
                { id: 'all', label: t('All', 'الكل'), count: members.length },
                {
                  id: 'active',
                  label: t('Active', 'سارية'),
                  count: members.filter((m) => m.state === 'active').length,
                },
                {
                  id: 'pending',
                  label: t('Invited', 'الدعوات'),
                  count: members.filter((m) => m.state === 'pending').length,
                },
                {
                  id: 'revoked',
                  label: t('Revoked', 'ملغاة'),
                  count: members.filter((m) => m.state === 'revoked').length,
                },
              ]}
              value={tab}
              onChange={setTab}
            />
            {filtered.length === 0 ? (
              <Empty
                title={t('No matching people', 'لا توجد نتائج')}
                action={
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setTerm('')
                      setTab('all')
                    }}
                  >
                    {t('Show everyone', 'عرض الجميع')}
                  </Button>
                }
              />
            ) : (
              <div className="list">
                {filtered.map((m) => (
                  <Row
                    id={'person-' + m.id}
                    key={m.id}
                    start={<Avatar name={localeName(m, t)} />}
                    title={localeName(m, t)}
                    sub={scopeName(m.scope, t) + ' · ' + localeName(orgs[m.org], t)}
                    end={<Membership member={m} />}
                    onClick={() => open('person-' + m.id)}
                  />
                ))}
              </div>
            )}
          </div>
        </Panel>
      </div>
      {detail && !selected && (
        <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
          <p>404</p>
        </Inspector>
      )}
      {selected && <PersonDetail key={selected.id} member={selected} />}
      {inviting && <Invite onClose={() => setInviting(false)} />}
      {catalogue && (
        <Modal
          title={scopeName(catalogue, t)}
          onClose={() => setCatalogue(undefined)}
          actions={
            <Button variant="secondary" onClick={() => setCatalogue(undefined)}>
              {t('Done', 'تم')}
            </Button>
          }
        >
          <div className="stack">
            <div className="line">
              <MailPlus size={18} />
              {catalogue !== 'member'
                ? t('Scope • One store', 'النطاق • فرع واحد')
                : t('Scope • One organization', 'النطاق • مؤسسة واحدة')}
            </div>
            <ScopeReview scope={catalogue} />
          </div>
        </Modal>
      )}
    </Page>
  )
}
