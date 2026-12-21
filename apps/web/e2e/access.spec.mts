import { test, expect, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const details = (page: Page) => page.getByLabel('Record details')
const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true })

async function switchRole(page: Page, role: 'admin' | 'delegate' | 'owner') {
  await button(page, 'Preview controls').click()
  await page.locator(`[data-role="${role}"]`).click()
}

async function scenario(page: Page, id: string) {
  await button(page, 'Preview controls').click()
  const choice = page.locator(`[data-case="${id}"]`)
  if (!(await choice.isVisible())) await button(page, 'Entry, errors and exceptions').click()
  await choice.click()
}

async function denied(page: Page) {
  await expect(heading(page, 'Access unavailable')).toBeVisible()
  await expect(page.getByText('403', { exact: true })).toBeVisible()
  await expect(page.locator('main, [data-screen], [data-row]')).toHaveCount(0)
  await expect(details(page)).toHaveCount(0)
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
})

test('Admin searches 535 contexts using Arabic digits, navigates parents and reopens a recent record', async ({
  page,
}) => {
  await switchRole(page, 'admin')
  await expect(heading(page, 'Organizations')).toBeVisible()
  await expect(
    page.locator('[data-screen="runs"], [data-screen="requests"], [data-screen="invoices"]'),
  ).toHaveCount(0)
  const results = page.getByRole('main').getByRole('status')
  await expect(results).toHaveText('Results · 535')
  const search = page.getByRole('searchbox', { name: 'Search organizations' })
  await search.fill('ORG ٥٣٤')
  await expect(results).toHaveText('Results · 1')
  await expect(page.locator('[data-row="org-533"]')).toContainText('Juno Garden · Mahboula')
  await search.press('Enter')
  await expect(details(page)).toContainText('ORG-534')
  const path = details(page).getByRole('navigation', { name: 'Organization path' })
  await expect(path.getByRole('button', { name: 'StudentHub' })).toBeVisible()
  await path.getByRole('button', { name: 'Juno Garden', exact: true }).click()
  await expect(details(page)).toContainText('ORG-012')
  await button(page, 'Browse all').click()
  await expect(results).toHaveText('Results · 29')
  await button(page, 'All').click()
  await expect(results).toHaveText('Results · 535')
  await button(page, 'Juno Garden · Mahboula').click()
  await expect(details(page)).toContainText('ORG-534')
})

test('A delegate invitation requires one store, grants nothing and cannot be activated by cancelling it', async ({
  page,
}) => {
  await switchRole(page, 'admin')
  await button(page, 'Access').click()
  await button(page, 'Invite').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Display name').fill('Sami Ahmad')
  await dialog.getByLabel('Choose organization').fill('ORG-001')
  await dialog.getByRole('button', { name: /Bayt Roasters.*ORG-001/ }).click()
  await expect(dialog.getByRole('combobox', { name: 'Role' })).toHaveValue('delegate')
  await expect(button(page, 'Review invitation')).toBeDisabled()
  await dialog.getByRole('combobox', { name: 'Store' }).selectOption({ label: 'Sharq' })
  await button(page, 'Review invitation').click()
  await expect(dialog).toContainText('Sharq')
  await expect(dialog).toContainText('No message is sent and no access is granted.')
  await button(page, 'Create invitation').click()
  await expect(details(page)).toContainText('Sami Ahmad')
  await expect(details(page)).toContainText('Invitation pending. There is no active access.')
  await expect(details(page).getByText('Allowed', { exact: true })).toHaveCount(0)
  await button(page, 'Cancel invitation').click()
  await dialog.getByLabel('Reason for the audit log').fill('Store assignment changed')
  await button(page, 'Confirm').click()
  await expect(details(page)).toContainText('Invitation cancelled. No access was granted.')
  await expect(button(page, 'Restore role')).toHaveCount(0)
})

test('An administrator can audit a scoped revocation and the next delegate read returns 403', async ({
  page,
}) => {
  await switchRole(page, 'admin')
  await button(page, 'People').click()
  await page.locator('[data-row="person-0"]').click()
  const panel = details(page)
  await expect(panel).toContainText('Faisal Mansour')
  await expect(panel).toContainText('Salmiya')
  for (const label of ['Draft staffing requests', 'Prepare timesheets']) {
    await expect(panel.locator('.adPermission').filter({ hasText: label })).toContainText('Allowed')
  }
  for (const label of ['Approve hours at own store', 'View billing', 'Approve payroll']) {
    await expect(panel.locator('.adPermission').filter({ hasText: label })).toContainText('Denied')
  }
  await button(page, 'Revoke access').click()
  await expect(button(page, 'Confirm')).toBeDisabled()
  await page.getByLabel('Reason for the audit log').fill('Store assignment ended')
  await button(page, 'Confirm').click()
  await expect(panel).toContainText('Access was revoked.')
  await expect(panel.getByText('Allowed', { exact: true })).toHaveCount(0)
  await button(page, 'Close details').click()
  await button(page, 'Audit log').click()
  await page.getByRole('button', { name: /Store assignment ended/ }).click()
  await expect(panel).toContainText('Ali Fahad')
  await expect(panel).toContainText(
    'Revoke access · Faisal Mansour · P-701 · Employer delegate · ORG-001 · Salmiya · Store assignment ended',
  )
  await button(page, 'Close details').click()
  await switchRole(page, 'delegate')
  await denied(page)
  await button(page, 'Return to my account').click()
  await expect(heading(page, 'No workspaces yet')).toBeVisible()
  await switchRole(page, 'owner')
  await expect(heading(page, 'Hiring requests')).toBeVisible()
})

test('A foreign company is denied without listing records', async ({ page }) => {
  await scenario(page, 'foreign')
  await denied(page)
})

test('Stale access clears a previously open record and returns to an account with no grants', async ({
  page,
}) => {
  await switchRole(page, 'admin')
  await page.locator('[data-row="org-0"]').click()
  await expect(details(page)).toContainText('Bayt Roasters')
  await scenario(page, 'revoked')
  await denied(page)
  await button(page, 'Return to my account').click()
  await expect(heading(page, 'No workspaces yet')).toBeVisible()
  await expect(page.getByText('Bayt Roasters')).toHaveCount(0)
})

test('Expired session hides the current record until sign-in and resumes the same authorized record', async ({
  page,
}) => {
  await switchRole(page, 'admin')
  await page.locator('[data-row="org-0"]').click()
  await expect(details(page)).toContainText('ORG-001')
  await scenario(page, 'expired')
  await expect(heading(page, 'Your session expired')).toBeVisible()
  await expect(page.getByText('401', { exact: true })).toBeVisible()
  await expect(page.locator('main, [data-row]')).toHaveCount(0)
  await expect(details(page)).toHaveCount(0)
  await button(page, 'Sign in again').click()
  await expect(details(page)).toContainText('ORG-001')
})

test('The chooser waits for a company and store, then replaces the current records on switch', async ({
  page,
}) => {
  await scenario(page, 'choices')
  await expect(heading(page, 'Choose a workspace')).toBeVisible()
  await expect(page.locator('main, [data-screen]')).toHaveCount(0)
  await expect(page.locator('[data-row]')).toHaveCount(4)
  await page.locator('[data-row="unit-1-1"]').click()
  await expect(heading(page, 'Hiring requests')).toBeVisible()
  await expect(button(page, 'Switch workspace')).toContainText('Marble Studio · Sharq')
  await expect(page.locator('[data-row="R-1041"]')).toBeVisible()
  await expect(page.locator('[data-row="R-1042"], [data-screen="people"]')).toHaveCount(0)
  await button(page, 'Switch workspace').click()
  await page.locator('[data-row="unit-0-0"]').click()
  await expect(button(page, 'Switch workspace')).toContainText('Bayt Roasters · Salmiya')
  await expect(page.locator('[data-row="R-1042"]')).toBeVisible()
  await expect(page.locator('[data-row="R-1041"]')).toHaveCount(0)
})

test('An account with no grants can change preferences without gaining a workspace', async ({ page }) => {
  await scenario(page, 'none')
  await expect(heading(page, 'No workspaces yet')).toBeVisible()
  await expect(page.locator('main, [data-row], [data-screen]')).toHaveCount(0)
  await button(page, 'My account').click()
  const account = page.getByRole('dialog', { name: 'My account' })
  await expect(account).toContainText('Language')
  await expect(account).toContainText('Appearance')
  await expect(account.getByRole('button', { name: /profile|workspace|administration/i })).toHaveCount(0)
})

test('The delegate can prepare a timesheet for one store but cannot approve hours or open billing', async ({
  page,
}) => {
  await switchRole(page, 'delegate')
  await expect(heading(page, 'Hiring requests')).toBeVisible()
  await expect(page.locator('[data-screen="invoices"]')).toHaveCount(0)
  await button(page, 'Switch workspace').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('[data-row]')).toHaveCount(1)
  await expect(dialog.locator('[data-row="unit-0-0"]')).toContainText('Salmiya')
  await button(page, 'Close').click()
  await button(page, 'Timesheets').click()
  await page.locator('[data-row="R-986"]').click()
  await expect(button(page, 'Prepare timesheet')).toBeVisible()
  await expect(button(page, 'Approve hours')).toHaveCount(0)
  await button(page, 'Prepare timesheet').click()
  await button(page, 'Submit for approval').click()
  await expect(details(page)).toContainText('Prepared by Faisal Mansour')
  await expect(details(page)).toContainText('Awaiting approval')
  await expect(button(page, 'Approve hours')).toHaveCount(0)
  await button(page, 'Close details').click()
  await scenario(page, 'forbidden')
  await denied(page)
})

test('A new bilingual organization and store start without grants and can be found by store', async ({
  page,
}) => {
  await switchRole(page, 'admin')
  await button(page, 'New organization').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('English name').fill('Orchid House')
  await expect(button(page, 'Create organization')).toBeDisabled()
  await dialog.getByLabel('Arabic name').fill('بيت الأوركيد')
  await button(page, 'Create organization').click()
  await expect(details(page)).toContainText('No active or pending access.')
  await button(page, 'Add store').click()
  await dialog.getByLabel('English name').fill('Orchid North')
  await dialog.getByLabel('Arabic name').fill('فرع الشمال')
  await dialog.getByRole('button', { name: 'Add store' }).click()
  await expect(details(page)).toContainText('Orchid North')
  await button(page, 'Close details').click()
  await page.getByRole('searchbox', { name: 'Search organizations' }).fill('فرع الشمال')
  await expect(page.getByRole('main').getByRole('status')).toHaveText('Results · 1')
  await expect(page.locator('[data-row="org-535"]')).toContainText('Orchid House')
})

test('An administrator owns a directory exception, reviews a bilingual entry and records the resolution', async ({
  page,
}) => {
  await switchRole(page, 'admin')
  await button(page, 'Exceptions').click()
  await page.locator('[data-row="exception-20"]').click()
  await button(page, 'Take ownership').click()
  await expect(details(page)).toContainText('Ali Fahad')
  await button(page, 'Open related record').click()
  await expect(heading(page, 'Reference data')).toBeVisible()
  await button(page, 'New entry').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('English label').fill('Salmiya')
  await dialog.getByLabel('Arabic label').fill('الجابرية')
  await expect(button(page, 'Review')).toBeDisabled()
  await dialog.getByLabel('English label').fill('Jabriya')
  await button(page, 'Review').click()
  await expect(dialog).toContainText('الجابرية')
  await button(page, 'Save').click()
  await expect(details(page)).toContainText('Jabriya')
  await button(page, 'Close details').click()
  await button(page, 'Exceptions').click()
  await page.locator('[data-row="exception-20"]').click()
  await button(page, 'Record resolution').click()
  await expect(button(page, 'Confirm')).toBeDisabled()
  await dialog.getByLabel('What changed?').fill('Both area names checked')
  await button(page, 'Confirm').click()
  await expect(details(page)).toContainText('Closed')
  await expect(details(page)).toContainText('Both area names checked')
})
