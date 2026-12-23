// Local, UTF-8 payroll input. Workers and bank accounts are resolved by placement,
// never accepted from a CSV. No file leaves the browser.
export const columns = [
  'placement',
  'period',
  'effective',
  'hours',
  'rate',
  'adjustment',
  'source',
  'reason',
] as const
export type SalaryEntry = Record<(typeof columns)[number], string>
export const header = columns.join(',')
export const csvLimit = 65536
type Translator = (en: string, ar: string) => string

// Accept native Arabic numerals and a Kuwaiti decimal separator. Reject grouping,
// partial numbers and exponent notation. Keep KWD arithmetic in integer fils.
export function decimal(text: string, digits: number, signed = false): number | null {
  const value = text
    .trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .replace('٫', '.')
    .replace('−', '-')
  if (!new RegExp('^' + (signed ? '[-+]?' : '') + '[0-9]{1,7}(?:[.][0-9]{1,' + digits + '})?$').test(value))
    return null
  const [whole, fraction = ''] = value.replace(/^[+-]/, '').split('.')
  return (value.startsWith('-') ? -1 : 1) * Number(whole + fraction.padEnd(digits, '0'))
}

export function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(value + 'T00:00:00Z')
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value
}

// One physical record per line, supporting commas and escaped quotes in reasons.
function splitLine(line: string): string[] | null {
  const fields: string[] = []
  let cur = ''
  let quoted = false
  let endQuote = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c !== '"') cur += c
      else if (line[i + 1] === '"') {
        cur += '"'
        i++
      } else {
        quoted = false
        endQuote = true
      }
    } else if (c === ',') {
      fields.push(cur.trim())
      cur = ''
      endQuote = false
    } else if (endQuote) {
      if (c !== ' ') return null
    } else if (c === '"') {
      if (cur.trim()) return null
      cur = ''
      quoted = true
    } else cur += c
  }
  return quoted ? null : [...fields, cur.trim()]
}

export function readPayroll(text: string, t: Translator): { issues: string[]; rows: SalaryEntry[] } {
  const issues: string[] = []
  const rows: SalaryEntry[] = []
  if (text.length > csvLimit) {
    return { issues: [t('Use a file under 64 KB.', 'استخدم ملفًا أصغر من ٦٤ كيلوبايت.')], rows }
  }
  const lines = text
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/)
  const keys = splitLine(lines[0] ?? '')
  if (!keys || keys.length !== columns.length || keys.some((key, i) => key !== columns[i])) {
    return {
      issues: [
        t(
          'Keep the column names and order shown in the example.',
          'حافظ على أسماء الأعمدة وترتيبها كما في المثال.',
        ),
      ],
      rows,
    }
  }
  if (lines.length < 2 || lines.length > 101) {
    return {
      issues: [t('Include 1–100 rows below the header.', 'أضف من صف واحد إلى ١٠٠ صف بعد العناوين.')],
      rows,
    }
  }
  lines.slice(1).forEach((line, i) => {
    const parts = splitLine(line)
    if (!parts || parts.length !== columns.length || parts.some((x) => x.length > 160)) {
      issues.push(t('Check columns on line ', 'تحقّق من أعمدة السطر ') + (i + 2))
      return
    }
    const entry = Object.fromEntries(columns.map((name, n) => [name, parts[n]])) as SalaryEntry
    entry.placement = entry.placement.toUpperCase()
    rows.push(entry)
  })
  return { issues, rows }
}
