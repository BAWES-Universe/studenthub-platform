import { expect, test } from '@playwright/test'

test('Arabic text uses IBM Plex Sans Arabic with no letter spacing', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== 'http://127.0.0.1:4173') requests.push(request.url())
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Preview controls' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'العربية', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'إغلاق', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ar')
  const heading = page.getByRole('heading', { level: 1, name: 'استكشف الفرص' })
  await expect(heading).toBeVisible()
  const metrics = await heading.evaluate((node) => {
    const style = getComputedStyle(node)
    return { family: style.fontFamily, spacing: style.letterSpacing, weight: style.fontWeight }
  })
  expect(metrics.family).toContain('IBM Plex Sans Arabic')
  // Chromium reports a computed letter-spacing of 0 as the keyword normal.
  expect(metrics.spacing === '0px' || metrics.spacing === 'normal').toBe(true)
  const declared = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      let rules: CSSRuleList
      try {
        rules = sheet.cssRules
      } catch {
        continue
      }
      for (const rule of rules) {
        if (!(rule instanceof CSSStyleRule)) continue
        if (rule.selectorText.includes(':lang(ar)') && rule.style.letterSpacing)
          return rule.style.letterSpacing
      }
    }
    return ''
  })
  expect(declared).toBe('0px')
  expect(Number(metrics.weight)).toBeLessThanOrEqual(700)
  const price = page.locator('[data-mixed-price]').first()
  await expect(price).toBeVisible()
  const priceFamily = await price.evaluate((node) => getComputedStyle(node).fontFamily)
  expect(priceFamily).toContain('IBM Plex Sans Arabic')
  const loaded = await page.evaluate(async () => {
    await document.fonts.ready
    return document.fonts.check('16px "IBM Plex Sans Arabic"')
  })
  expect(loaded).toBe(true)
  expect(requests).toEqual([])
})
