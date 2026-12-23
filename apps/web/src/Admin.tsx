import { useEffect, useMemo, useState } from 'react'
import {
  ArrowUpRight,
  Building2,
  ChevronRight,
  CircleAlert,
  Clock3,
  CornerDownRight,
  Network,
  Plus,
  Search,
  ShieldCheck,
  Store,
  UserRoundPlus,
} from 'lucide-react'
import { useHub } from './hub'
import { Button, Empty, Field, Inspector, KV, Logo, Modal, Notice, Page, Panel, Pill, Row } from './ui'
import {
  adminOrgs,
  adminPeople,
  ensureAdmin,
  hasName,
  localeName,
  matches,
  orgCode,
  rootId,
  storesFor,
} from './adminData'
import { AdminAccess, Invite } from './AdminAccess'
import { AdminOperations, exceptionQueue } from './AdminOperations'
import type { Org } from './model'
import './admin.css'

export type { AdminExtra } from './adminData'

function EditDirectory({
  parent,
  addStore,
  onClose,
}: {
  parent: Org
  addStore: boolean
  onClose: () => void
}) {
  const { t, data, mutate, open } = useHub()
  const [name, setName] = useState('')
  const [ar, setAr] = useState('')
  const orgs = adminOrgs(data)
  const entries = addStore ? storesFor(data, parent.id) : orgs.filter((o) => o.parent === parent.id)
  const duplicate = hasName(entries, name, ar)
  const allowed = /[a-zA-Z0-9]/.test(name) && /[ء-ي]/.test(ar) && !duplicate
  function save() {
    if (!allowed) return
    const msg = t(
      addStore ? 'Store added' : 'Organization created',
      addStore ? 'أُضيف الفرع' : 'أُنشئت المؤسسة',
    )
    const ok = mutate(msg + ' · ' + t(name.trim(), ar.trim()) + ' · ' + orgCode(parent.id), (draft) => {
      const extra = ensureAdmin(draft)
      const fields = { name: name.trim(), ar: ar.trim() }
      if (addStore) {
        const stores = storesFor(draft, parent.id)
        extra.stores[parent.id] = [...stores, { id: stores.length, ...fields, archived: false }]
      } else {
        extra.organizations.push({ id: orgs.length, parent: parent.id, ...fields })
      }
    })
    if (ok) {
      onClose()
      if (!addStore) open('org-' + orgs.length)
    }
  }
  return (
    <Modal
      title={addStore ? t('Add store', 'إضافة فرع') : t('New organization', 'مؤسسة جديدة')}
      onClose={onClose}
      actions={
        <Button disabled={!allowed} onClick={save}>
          {addStore ? t('Add store', 'إضافة الفرع') : t('Create organization', 'إنشاء المؤسسة')}
        </Button>
      }
    >
      <div className="stack">
        <KV label={t('Under', 'الجهة الأم')} value={localeName(parent, t)} />
        <Field label={t('English name', 'الاسم بالإنجليزية')}>
          <input dir="ltr" value={name} onChange={(e) => setName(e.target.value)} maxLength={58} />
        </Field>
        <Field label={t('Arabic name', 'الاسم بالعربية')}>
          <input dir="rtl" value={ar} onChange={(e) => setAr(e.target.value)} maxLength={58} />
        </Field>
        {duplicate ? (
          <Notice tone="warn">
            {t('This name is already in use here.', 'هذا الاسم مستخدم في هذه الجهة.')}
          </Notice>
        ) : (
          <p className="muted small">
            {t(
              'Enter both names. Nobody receives access automatically.',
              'أدخل الاسمين. لا تُمنح أي صلاحيات تلقائيًا.',
            )}
          </p>
        )}
      </div>
    </Modal>
  )
}

function DirectoryDetail({ entry, entries, pick }: { entry: Org; entries: Org[]; pick: (o: Org) => void }) {
  const { t, data, go, open } = useHub()
  const [mode, setMode] = useState<'' | 'store' | 'create' | 'invite'>('')
  const [limit, setLimit] = useState(6)
  const children = entries.filter((o) => o.parent === entry.id)
  const stores = storesFor(data, entry.id)
  const members = adminPeople(data).filter((m) => m.org === entry.id && m.state !== 'revoked')
  const parents: Org[] = []
  for (let p = entry.parent; p !== null && entries[p]; p = entries[p].parent) parents.unshift(entries[p])
  const isRoot = entry.id === rootId
  return (
    <Inspector title={localeName(entry, t)} sub={orgCode(entry.id)}>
      <div className="stack adminScope">
        <nav className="adPath" aria-label={t('Organization path', 'التسلسل الإداري')}>
          {parents.map((o) => (
            <button key={o.id} onClick={() => open('org-' + o.id)}>
              {localeName(o, t)} <ChevronRight size={14} />
            </button>
          ))}
          <span>{localeName(entry, t)}</span>
        </nav>
        <div className="grid2">
          <Button variant="secondary" onClick={() => setMode('create')}>
            <Network size={17} />
            {t('Add subsidiary', 'إضافة مؤسسة تابعة')}
          </Button>
          {!isRoot && (
            <Button variant="secondary" onClick={() => setMode('store')}>
              <Plus size={17} />
              {t('Add store', 'إضافة فرع')}
            </Button>
          )}
        </div>
        {children.length > 0 && (
          <div className="tight">
            <div className="between">
              <strong>
                {t('Subsidiaries', 'الجهات التابعة')} · <bdi>{children.length}</bdi>
              </strong>
              <Button variant="quiet" size="sm" onClick={() => pick(entry)}>
                {t('Browse all', 'عرض الكل')}
              </Button>
            </div>
            <div className="list">
              {children.slice(0, limit).map((o) => (
                <Row
                  key={o.id}
                  id={'org-' + o.id}
                  title={localeName(o, t)}
                  start={<CornerDownRight size={16} />}
                  onClick={() => open('org-' + o.id)}
                />
              ))}
            </div>
            {children.length > limit && (
              <Button size="sm" variant="quiet" onClick={() => setLimit((n) => n + 10)}>
                {t('Show more', 'عرض المزيد')}
              </Button>
            )}
          </div>
        )}
        {!isRoot && (
          <>
            <div className="tight">
              <strong>
                {t('Stores', 'الفروع')} · <bdi>{stores.length}</bdi>
              </strong>
              {stores.length === 0 && (
                <p className="muted small">{t('No stores added yet.', 'لم تُضَف أي فروع بعد.')}</p>
              )}
              {stores.map((store) => (
                <div className="adStore between" key={store.id}>
                  <span className="line">
                    <Store size={16} />
                    {localeName(store, t)}
                  </span>
                  <bdi className="muted small num">
                    {orgCode(entry.id)}/{store.id + 1}
                  </bdi>
                </div>
              ))}
            </div>
            <div className="tight">
              <div className="between">
                <strong>
                  {t('People', 'الأشخاص')} · <bdi>{members.length}</bdi>
                </strong>
                <Button size="sm" variant="quiet" onClick={() => setMode('invite')}>
                  <UserRoundPlus size={16} />
                  {t('Invite', 'دعوة')}
                </Button>
              </div>
              {members.length === 0 ? (
                <p className="muted small">
                  {t('No active or pending access.', 'لا توجد صلاحيات سارية أو دعوات معلّقة.')}
                </p>
              ) : (
                <div className="list">
                  {members.map((m) => (
                    <Row
                      key={m.id}
                      id={'person-' + m.id}
                      title={localeName(m, t)}
                      end={
                        m.state === 'pending' ? (
                          <Pill tone="warn">{t('Pending', 'بانتظار القبول')}</Pill>
                        ) : (
                          <ShieldCheck size={16} />
                        )
                      }
                      onClick={() => go('people', 'person-' + m.id)}
                    />
                  ))}
                </div>
              )}
            </div>
          </>
        )}
        {mode === 'invite' && <Invite org={entry.id} onClose={() => setMode('')} />}
        {(mode === 'create' || mode === 'store') && (
          <EditDirectory parent={entry} addStore={mode === 'store'} onClose={() => setMode('')} />
        )}
      </div>
    </Inspector>
  )
}

function Directory() {
  const { t, data, open, close, detail, go } = useHub()
  const [term, setTerm] = useState('')
  const [parent, setParent] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)
  const [limit, setLimit] = useState(15)
  const [recent, setRecent] = useState<number[]>([0, 1, 2])
  const entries = useMemo(() => adminOrgs(data), [data])
  const selected = /^org-\d+$/.test(detail) ? entries[Number(detail.slice(4))] : undefined
  const pending = adminPeople(data).filter((m) => m.state === 'pending').length
  const exceptions = exceptionQueue(data, t).filter((e) => e.state !== 'resolved').length
  const recentId = selected?.id
  useEffect(() => {
    if (recentId === undefined) return
    setRecent((recents) => [recentId, ...recents.filter((id) => id !== recentId)].slice(0, 3))
  }, [recentId])
  const query = term.trim()
  const results = useMemo(
    () =>
      entries.filter((o) => {
        if (parent !== null && o.parent !== parent) return false
        return (
          !query ||
          matches(query, o.name, o.ar, orgCode(o.id)) ||
          storesFor(data, o.id).some((s) => matches(query, s.name, s.ar))
        )
      }),
    [query, data, entries, parent],
  )
  function scope(next: number | null) {
    setParent(next)
    setTerm('')
    setLimit(15)
    if (detail) close()
  }
  return (
    <Page
      title={t('Organizations', 'المؤسسات')}
      sub={t(
        'Find a company, review its stores or check who has access.',
        'ابحث عن مؤسسة، وتصفّح فروعها وراجع صلاحيات أعضاء الفريق.',
      )}
      actions={
        <Button onClick={() => setAdding(true)} aria-label={t('New organization', 'مؤسسة جديدة')}>
          <Plus size={17} />
          <span className="adLongLabel">{t('New organization', 'مؤسسة جديدة')}</span>
          <span className="adShortLabel">{t('New', 'إضافة')}</span>
        </Button>
      }
    >
      <div className="stack adminScope">
        <div className="adRibbon">
          <button className="adRoot" onClick={() => open('org-' + rootId)}>
            <span className="adBadge">
              <Network size={20} />
            </span>
            <span>
              <strong>
                <bdi>{entries.length}</bdi>
              </strong>
              <small>{t('Organization contexts', 'نطاقات المؤسسات')}</small>
            </span>
            <ArrowUpRight size={18} />
          </button>
          <button onClick={() => go('access')}>
            <span className="adBadge">
              <UserRoundPlus size={20} />
            </span>
            <span>
              <strong>
                <bdi>{pending}</bdi>
              </strong>
              <small>{t('Invitations pending', 'دعوات معلّقة')}</small>
            </span>
            <ArrowUpRight size={17} />
          </button>
          <button onClick={() => go('exceptions')}>
            <span className="adBadge">
              <CircleAlert size={20} />
            </span>
            <span>
              <strong>
                <bdi>{exceptions}</bdi>
              </strong>
              <small>{t('Open exceptions', 'حالات تحتاج متابعة')}</small>
            </span>
            <ArrowUpRight size={17} />
          </button>
        </div>
        <Panel className="adDirectory">
          <div className="tight">
            <div className="adLookup">
              <Search size={19} />
              <input
                type="search"
                value={term}
                onChange={(e) => {
                  setTerm(e.target.value)
                  setLimit(15)
                }}
                aria-label={t('Search organizations', 'البحث في المؤسسات')}
                placeholder={t('Company, store or ID', 'المؤسسة، الفرع أو الرقم')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && results[0]) open('org-' + results[0].id)
                }}
              />
            </div>
            {!query && parent === null && (
              <div className="adRecent">
                <span>
                  <Clock3 size={14} />
                  <span className="adRecentLabel">{t('Recent', 'المفتوحة مؤخرًا')}</span>
                </span>
                {recent.map(
                  (id) =>
                    entries[id] && (
                      <button key={id} onClick={() => open('org-' + id)}>
                        {localeName(entries[id], t)}
                      </button>
                    ),
                )}
              </div>
            )}
            <div className="adHeader">
              {parent === null ? (
                <strong>{t('All organizations', 'جميع المؤسسات')}</strong>
              ) : (
                <span className="adPath">
                  <button onClick={() => scope(null)}>
                    {t('All', 'الكل')} <ChevronRight size={14} />
                  </button>
                  {localeName(entries[parent], t)}
                </span>
              )}
              <span className="muted small" role="status">
                {t('Results', 'النتائج')} · <bdi>{results.length}</bdi>
              </span>
            </div>
            {!results.length ? (
              <Empty
                title={t('No matching organizations', 'لا توجد مؤسسات مطابقة')}
                action={
                  <Button variant="secondary" onClick={() => scope(null)}>
                    {t('Clear search', 'مسح البحث')}
                  </Button>
                }
              />
            ) : (
              <div className="list">
                {results.slice(0, limit).map((o) => {
                  const branches = storesFor(data, o.id)
                  const found = query && branches.find((b) => matches(query, b.name, b.ar))
                  return (
                    <Row
                      key={o.id}
                      id={'org-' + o.id}
                      title={localeName(o, t)}
                      start={o.id === rootId ? <Building2 size={24} /> : <Logo n={o.id} />}
                      sub={
                        <>
                          {o.parent !== null ? localeName(entries[o.parent], t) : t('Root', 'الجهة الرئيسية')}{' '}
                          · <bdi>{orgCode(o.id)}</bdi>
                        </>
                      }
                      end={
                        found ? (
                          <Pill tone="blue">{localeName(found, t)}</Pill>
                        ) : o.id === rootId ? (
                          <Network size={21} />
                        ) : (
                          <span className="adStoreCount">
                            <Store size={15} />
                            <bdi>{branches.length}</bdi>
                          </span>
                        )
                      }
                      onClick={() => open('org-' + o.id)}
                    />
                  )
                })}
              </div>
            )}
            {results.length > limit && (
              <Button variant="secondary" onClick={() => setLimit((n) => n + 30)}>
                {t('Show more', 'عرض المزيد')}
              </Button>
            )}
          </div>
        </Panel>
      </div>
      {detail && !selected && (
        <Inspector title={t('Record unavailable', 'السجل غير متاح')}>
          <p>404</p>
        </Inspector>
      )}
      {selected && (
        <DirectoryDetail key={selected.id} entry={selected} entries={entries} pick={(o) => scope(o.id)} />
      )}
      {adding && <EditDirectory parent={entries[rootId]} addStore={false} onClose={() => setAdding(false)} />}
    </Page>
  )
}

export default function Admin() {
  const { role, screen, t } = useHub()
  if (role !== 'admin') return <Empty title={t('Access required', 'يلزم الحصول على صلاحية')} />
  if (screen === 'organizations') return <Directory />
  if (screen === 'people' || screen === 'access') return <AdminAccess key={screen} />
  return <AdminOperations key={screen} />
}
