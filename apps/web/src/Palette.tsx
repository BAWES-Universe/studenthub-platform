import { useMemo, useState } from 'react'
import { Search, ArrowUpRight, CornerDownLeft, Building2 } from 'lucide-react'
import { useHub } from './hub'
import { Modal, Empty, Logo, Avatar } from './ui'
import { adminOrgs, adminPeople, orgCode, memberCode, normalize } from './adminData'
import { destination, navigation, pages } from './navigation'
type Result = {
  title: string
  meta: string
  keywords?: string
  page: string
  id?: string
  logo?: number
  person?: boolean
  command?: () => void
}
export function Palette({ dismiss, switcher }: { dismiss: () => void; switcher: () => void }) {
  const { role, screen, t, data, go } = useHub()
  const [term, setTerm] = useState(''),
    [active, setActive] = useState(0)
  const invoiceSearch = role === 'owner' && /^inv/i.test(term.trim())
  const index = useMemo(() => {
    const nav = navigation(t)
    const commands: Result[] = [
      ...pages[role].map((page) => ({ page, title: nav[page][0], meta: t('Go to', 'انتقل إلى') })),
      {
        page: 'switch',
        title: t('Switch workspace', 'تبديل مساحة العمل'),
        meta: t('Context', 'السياق'),
        command: switcher,
      },
    ]
    const records: Result[] =
      role === 'admin'
        ? [
            ...adminOrgs(data).map((o) => ({
              page: 'organizations',
              id: 'org-' + o.id,
              logo: o.id,
              title: t(o.name, o.ar),
              meta: orgCode(o.id),
              keywords: o.name + ' ' + o.ar,
            })),
            ...adminPeople(data).map((p) => ({
              page: 'people',
              id: 'person-' + p.id,
              title: t(p.name, p.ar),
              person: true,
              meta: memberCode(p.id),
              keywords: p.name + ' ' + p.ar,
            })),
          ]
        : data.jobs.map((j) => {
            const page = invoiceSearch && j.invoice !== 'none' ? 'invoices' : destination(role, j, screen)
            return {
              page,
              id: j.id,
              logo: j.org,
              title: t(j.title, j.titleAr),
              meta: [j.id, t(j.company, j.companyAr), t(j.worker, j.workerAr)].filter(Boolean).join(' · '),
              keywords: [
                j.title,
                j.titleAr,
                j.company,
                j.companyAr,
                j.location,
                j.locationAr,
                j.worker,
                j.workerAr,
                role === 'billing' || (role === 'owner' && j.invoice !== 'none')
                  ? 'INV-' + j.id.slice(2)
                  : '',
              ].join(' '),
            }
          })
    return {
      defaults: [...records.slice(0, 4), ...commands],
      items: [...records, ...commands].map((row) => ({
        row,
        key: normalize([row.title, row.meta, row.keywords].join('|')),
      })),
    }
  }, [data, role, screen, t, switcher, invoiceSearch])
  const list = useMemo(() => {
    const token = normalize(term)
    if (!token) return index.defaults
    return index.items
      .filter((x) => x.key.includes(token))
      .slice(0, 30)
      .map((x) => x.row)
  }, [index, term])
  function select(row?: Result) {
    if (!row) return
    dismiss()
    if (row.command) row.command()
    else go(row.page, row.id)
  }
  function move(dir: number) {
    const next = (active + dir + list.length) % Math.max(list.length, 1)
    setActive(next)
    document.getElementById('choice-' + next)?.scrollIntoView({ block: 'nearest' })
  }
  return (
    <Modal title={t('Search or jump to…', 'ابحث أو انتقل إلى…')} onClose={dismiss}>
      <div className="palette">
        <label className="searchfield">
          <Search />
          <input
            aria-label={t('Search records and pages', 'ابحث في السجلات والصفحات')}
            role="combobox"
            aria-expanded="true"
            aria-controls="results"
            aria-autocomplete="list"
            aria-activedescendant={list.length ? 'choice-' + active : undefined}
            data-initial=""
            autoComplete="off"
            placeholder={t('Search records and pages', 'ابحث في السجلات والصفحات')}
            value={term}
            onChange={(e) => {
              setActive(0)
              setTerm(e.target.value)
              document.getElementById('results')?.scrollTo(0, 0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                move(e.key === 'ArrowUp' ? -1 : 1)
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                select(list[active])
              }
            }}
          />
        </label>
        <div role="listbox" id="results" aria-label={t('Search results', 'نتائج البحث')}>
          {list.map((item, i) => {
            const Icon = navigation(t)[item.page]?.[1] || Building2
            return (
              <button
                type="button"
                role="option"
                id={'choice-' + i}
                aria-selected={active === i}
                key={item.id ?? item.page}
                onClick={() => select(item)}
              >
                {item.person ? (
                  <Avatar name={item.title} />
                ) : item.logo !== undefined ? (
                  <Logo n={item.logo} />
                ) : (
                  <Icon size={19} />
                )}
                <span className="row-text">
                  <b>{item.title}</b>
                  <span className="row-sub">{item.meta}</span>
                </span>
                {i === active ? <CornerDownLeft size={16} /> : <ArrowUpRight size={16} />}
              </button>
            )
          })}
          {!list.length && (
            <Empty title={t('No matches in this workspace', 'لا توجد نتائج في هذه المساحة')} />
          )}
        </div>
      </div>
    </Modal>
  )
}
