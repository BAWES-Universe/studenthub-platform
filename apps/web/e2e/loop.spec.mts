import { expect, test } from '@playwright/test'

test('Search, invite, contract, hours and invoice stay on one placement', async ({ page }) => {
  test.setTimeout(200000)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  const requests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== 'http://127.0.0.1:4173') requests.push(request.url())
  })
  const detail = page.locator('.inspector')
  const dialog = page.getByRole('dialog')
  const click = async (name: string) => {
    const surface = (await dialog.count()) ? dialog : (await detail.count()) ? detail : page.locator('main')
    await surface.getByRole('button', { name, exact: true }).click()
  }
  const account = async (role: string, screen?: string) => {
    await page.locator('[data-preview]').click()
    await dialog.locator('[data-role=' + role + ']').click()
    await expect(dialog).toHaveCount(0)
    if (screen) await page.locator('.rail [data-screen=' + screen + ']').click()
  }

  await page.goto('/')
  await account('recruiter', 'pool')
  await page.getByRole('searchbox', { name: 'Search candidates' }).fill('Noor Salem')
  await page.getByRole('checkbox', { name: 'Select Noor Salem' }).check()
  await click('Invite to request')
  await dialog.locator('[data-request="R-1042"]').click()
  await click('Send invitation')
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: /Invitations/ }).click()
  await expect(page.locator('main')).toContainText('R-1042')

  await account('worker', 'applications')
  await page.locator('main [data-row^="INV-"]').click()
  await click('Accept invitation')
  await click('Confirm')
  await click('Sign contract')
  await click('Confirm')
  await expect(detail).toContainText('CTR-1042')
  await expect(detail).toContainText('Commercial preview only')

  await page.locator('.rail [data-screen=shifts]').click()
  await page.locator('main [data-row="R-1042"]').click()
  await click('Clock in')
  await click('Clock out')
  await dialog.locator('input').first().fill('5')
  await click('Submit hours')
  await expect(detail).toContainText('R-1042')

  await account('owner', 'time')
  await page.locator('main [data-row="R-1042"]').click()
  await click('Approve hours')
  await click('Confirm approval')

  await account('ops', 'attendance')
  await page.locator('main [data-row="R-1042"]').click()
  await click('Verify for finance')
  await click('Confirm')

  await account('payroll')
  await page.getByRole('button', { name: 'New input', exact: true }).click()
  await dialog.locator('[data-input="R-1042"]').click()
  await click('Review input')
  await expect(dialog).toContainText('16.250 KWD')
  await click('Submit for approval')

  await account('approver')
  await page.locator('main [data-row="R-1042"]').click()
  await click('Approve pay')
  await click('Confirm')

  await account('billing')
  await page.locator('main [data-row="R-1042"]').click()
  await click('Create draft')
  await click('Mark reviewed')
  await click('Issue invoice')
  await expect(dialog).toContainText('25.000 KWD')
  await click('Confirm')
  await detail.locator('summary', { hasText: 'Line sources' }).click()
  await expect(detail).toContainText('CTR-1042')

  await account('owner', 'invoices')
  await page.locator('main [data-row="R-1042"]').click()
  await expect(detail).toContainText('25.000 KWD')
  await expect(detail).not.toContainText('16.250 KWD')
  await detail.locator('summary', { hasText: 'Line sources' }).click()
  await expect(detail).toContainText('CTR-1042')

  expect(errors).toEqual([])
  expect(requests).toEqual([])
})
