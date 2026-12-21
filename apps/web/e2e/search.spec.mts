import { test, expect } from '@playwright/test'
test('Warm palette and context lookups · 535 contexts', async ({ page }) => {
  await page.goto('/')
  await page.locator('[data-preview]').click()
  await page.locator('[data-role=admin]').click()
  await expect(page.locator('main')).toContainText('535')
  const measures = await page.evaluate(async () => {
    await document.fonts.ready
    const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))
    const open: number[] = [],
      search: number[] = []
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    for (let i = 0; i < 35; i++) {
      const t = performance.now()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
      await frame()
      await frame()
      const input = document.querySelector<HTMLInputElement>('[role=combobox]')!
      if (input !== document.activeElement) throw Error('Search lost focus')
      open.push(performance.now() - t)
      const id = 'ORG-' + String(1 + ((i * 97) % 534)).padStart(3, '0')
      const s = performance.now()
      setter.call(input, id)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await frame()
      await frame()
      if (!document.querySelector('[role=option]')?.textContent?.includes(id))
        throw Error('Wrong match ' + id)
      search.push(performance.now() - s)
      document.querySelector<HTMLButtonElement>('dialog .modal-head button')!.click()
      await frame()
    }
    return { open: open.slice(5), search: search.slice(5) }
  })
  for (const [step, points] of Object.entries(measures)) {
    const samples = points.sort((a, b) => a - b)
    expect(samples).toHaveLength(30)
    console.log(step, JSON.stringify({ samples, median: (samples[14] + samples[15]) / 2, p95: samples[28] }))
  }
})
