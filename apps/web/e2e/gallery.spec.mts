import { expect, test } from '@playwright/test'
import { pages } from '../src/navigation'
import { type Role } from '../src/model'
import { mkdir } from 'node:fs/promises'
for (const width of [320, 390, 1440]) {
  test('Layout · ' + width + 'px · both languages, themes and all roles', async ({ page }) => {
    test.setTimeout(240000)
    await page.setViewportSize({ width, height: width === 320 ? 630 : width === 390 ? 844 : 922 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const check = async (label: string) => {
      const issues = await page.evaluate(async () => {
        await document.fonts.ready
        return [
          ...document.querySelectorAll<HTMLElement>(
            'html,body,main,.page,.bar,.panel,.bottom,.bottom button span,.toolbar,.page-heading,.inspect-head,.inspect-body,.inspector,dialog[open],.modal-body',
          ),
        ].flatMap((x) => {
          if (!x.getClientRects().length || x.closest('[inert],[hidden]')) return []
          return x.scrollWidth > x.clientWidth + 1
            ? [(x.className || x.textContent?.slice(0, 16)) + ' ' + x.scrollWidth + '/' + x.clientWidth]
            : []
        })
      })
      if (issues.length) errors.push(label + ' ' + issues.join(', '))
    }
    const photo = async (label: string) => {
      if (!process.env.SHU_PHOTOS) return
      await mkdir('docs/evidence', { recursive: true })
      await page.mouse.move(1, 1)
      await page.screenshot({ path: 'docs/evidence/' + label + '.jpg', quality: 89 })
    }
    for (const ar of [false, true]) {
      await page.goto('/')
      const preview = page.locator('[data-preview]')
      const choose = async (role: string) => {
        await preview.click()
        await page.locator('[data-role=' + role + ']').click()
        await expect(page.locator('dialog')).toHaveCount(0)
      }
      for (const dark of [false, true]) {
        await preview.click()
        if (ar && !dark) await page.locator('dialog [aria-label="العربية"]').click()
        if (dark) await page.locator('dialog .lucide-moon').click()
        await page.locator('[data-role=worker]').click()
        await expect(page.locator('html')).toHaveAttribute('dir', ar ? 'rtl' : 'ltr')
        await expect(page.locator('html')).toHaveAttribute('data-theme', dark ? 'dark' : 'light')
        await check('discover')
        await photo([width, ar ? 'ar' : 'en', dark ? 'dark' : 'light'].join('-'))
      }
      await preview.click()
      await page.locator('dialog .lucide-sun').click()
      await page.locator('[data-role=worker]').click()
      for (const role of Object.keys(pages) as Role[]) {
        await choose(role)
        await check(role + ' ' + ar)
        if (
          width === 1440 &&
          ['owner', 'recruiter', 'admin', 'payroll', 'billing', 'support', 'ops'].includes(role) &&
          (!ar || role === 'admin')
        ) {
          if (role === 'recruiter') await page.locator('main [data-row="R-1015"]').click()
          if (role === 'payroll') await page.locator('main [data-row="R-973"]').click()
          if (role === 'support' || role === 'ops') await page.locator('main [data-row]').first().click()
          await check('capture ' + role)
          await photo(role + (ar ? '-ar' : ''))
          if (await page.locator('.inspector').count()) await page.keyboard.press('Escape')
        }
        for (const name of pages[role].slice(1)) {
          if (width < 821 && pages[role].indexOf(name) >= 4 && pages[role].length > 5) {
            await page.locator('.bottom button').last().click()
            await page.locator('dialog [data-screen=' + name + ']').click()
          } else
            await page.locator((width < 821 ? '.bottom' : '.rail') + ' [data-screen=' + name + ']').click()
          await expect(page).toHaveURL(new RegExp('/' + name + '$'))
          await check(role + '/' + name + ' ' + ar)
        }
      }
    }
    expect(errors).toEqual([])
  })
}
