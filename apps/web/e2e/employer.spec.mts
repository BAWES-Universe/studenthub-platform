import { expect, test, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const details = (page: Page) => page.getByRole('complementary', { name: 'Record details' })
const row = (page: Page, id: string) => page.locator('main [data-row="' + id + '"]')

async function actor(page: Page, role: 'owner' | 'delegate' | 'worker' | 'ops') {
  await button(page, 'Preview controls').click()
  await page.locator('dialog [data-role="' + role + '"]').click()
}

async function scenario(page: Page, name: 'arm' | 'normal' | 'forbidden') {
  await button(page, 'Preview controls').click()
  const state = page.locator('dialog [data-case="' + name + '"]')
  if (!(await state.isVisible())) await button(page, 'Entry, errors and exceptions').click()
  await state.click()
}

async function switchStore(page: Page, unit: string) {
  await button(page, 'Switch workspace').click()
  await page.locator('dialog [data-row="unit-' + unit + '"]').click()
  await expect(page).toHaveURL(/#\/hiring$/)
  await expect(details(page)).toHaveCount(0)
}

async function find(page: Page, query: string) {
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox').fill(query)
}

test('Ordinary entry → save after 503 → review and open exactly one candidate-visible request', async ({
  page,
}) => {
  await page.goto('/')
  await scenario(page, 'normal')
  await expect(page.getByRole('heading', { name: 'Welcome to StudentHub' })).toBeVisible()
  await expect(page.getByRole('main')).toHaveCount(0)
  await button(page, 'Sign in').click()
  await expect(page.getByRole('heading', { name: 'Hiring requests' })).toBeVisible()
  await expect(page).toHaveURL(/#\/hiring$/)
  await scenario(page, 'arm')

  const title = 'Gallery check-in host'
  const duties = 'Welcome ticket holders at gate three.'
  await button(page, 'New request').click()
  const form = page.getByRole('dialog', { name: 'New request' })
  await form.getByLabel('Position title').fill(title)
  await form.getByLabel('Duties').fill(duties)
  await form.getByLabel('Advertised hourly rate').fill('3.875')
  await button(page, 'Save draft').click()

  const fault = page.getByRole('dialog', { name: 'Service unavailable' })
  await expect(fault).toContainText('503')
  await expect(row(page, 'R-1043')).toHaveCount(0)
  await fault.getByRole('button', { name: 'Try again' }).click()
  await expect(form.getByLabel('Position title')).toHaveValue(title)
  await expect(form.getByLabel('Duties')).toHaveValue(duties)
  await expect(form.getByLabel('Advertised hourly rate')).toHaveValue('3.875')
  await button(page, 'Review').click()
  const review = page.getByRole('dialog', { name: 'Review request' })
  await expect(review).toContainText('3.875 KWD')
  await expect(review).toContainText(title)
  await button(page, 'Save draft').click()
  await expect(details(page)).toContainText('Private draft')
  await expect(details(page)).toContainText(duties)
  await expect(row(page, 'R-1043')).toContainText(title)
  await expect(page.locator('main [data-row]').filter({ hasText: title })).toHaveCount(1)

  await actor(page, 'worker')
  await find(page, title)
  await expect(page.getByText('No matches in this workspace')).toBeVisible()
  await page.keyboard.press('Escape')
  await actor(page, 'owner')
  await row(page, 'R-1043').click()
  await button(page, 'Open for applications').click()
  await expect(row(page, 'R-1043')).toContainText('Open')
  await expect(details(page)).toContainText('Awaiting assignment')
  await actor(page, 'worker')
  await find(page, title)
  await expect(page.getByRole('option')).toHaveCount(1)
  await page.getByRole('option').click()
  await expect(details(page)).toContainText('3.875 KWD')
  await expect(details(page)).toContainText(duties)
  await expect(button(page, 'Apply')).toBeVisible()
})

test('Fast opening stays in its own branch across lists, search, and a stale record link', async ({
  page,
}) => {
  await page.goto('/')
  await actor(page, 'owner')
  const title = 'Salmiya weekend service'
  await button(page, 'New request').click()
  await page.getByLabel('Position title').fill(title)
  await button(page, 'Create and open').click()
  await expect(page).toHaveURL(/#\/hiring\/R-1043$/)
  const savedLink = page.url()
  await expect(details(page)).toContainText(title)
  for (const unit of ['0-1', '1-0']) {
    await switchStore(page, unit)
    await expect(row(page, 'R-1043')).toHaveCount(0)
    await expect(page.getByRole('main')).not.toContainText(title)
    await find(page, 'R-1043')
    await expect(page.getByText('No matches in this workspace')).toBeVisible()
    await page.keyboard.press('Escape')
    await page.goto(savedLink)
    await expect(details(page)).toContainText('404')
    await expect(details(page)).not.toContainText(title)
    await button(page, 'Return to queue').click()
  }
  await switchStore(page, '0-0')
  await expect(row(page, 'R-1043')).toContainText(title)
})

test('Sadu prepares an owner draft, revocation cancels pending execution and manual opening retains attribution', async ({
  page,
}) => {
  await page.goto('/')
  await actor(page, 'owner')
  await button(page, 'Assistant').click()
  const assistant = page.getByRole('dialog', { name: 'Sadu · Assistant' })
  await expect(assistant).toContainText('Bayt Roasters · Salmiya')
  await button(page, 'Prepare proposal').click()
  await expect(assistant).toContainText('Proposed')
  await expect(assistant).toContainText('Sadu on behalf of Dana Nasser')
  await expect(button(page, 'Run approved action')).toHaveCount(0)
  await button(page, 'Approve proposal').click()
  await expect(assistant).toContainText('Approved')
  await expect(row(page, 'R-1043')).toHaveCount(0)
  await button(page, 'Run approved action').click()
  await expect(assistant).toContainText('Executed')
  await expect(assistant).toContainText('SA-401')
  await button(page, 'Inspect draft · R-1043').click()
  await expect(details(page)).toContainText('Private draft')
  await expect(details(page)).toContainText('Agent draft')
  await button(page, 'Assistant').click()
  await button(page, 'Prepare proposal').click()
  await button(page, 'Approve proposal').click()
  await button(page, 'Revoke access').click()
  await expect(assistant).toContainText('Failed')
  await expect(assistant).toContainText('Delegation revoked')
  await expect(button(page, 'Run approved action')).toHaveCount(0)
  await expect(button(page, 'Prepare proposal')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(row(page, 'R-1044')).toHaveCount(0)
  await button(page, 'Open for applications').click()
  await expect(details(page)).toContainText('Awaiting assignment')
  await actor(page, 'ops')
  await find(page, 'R-1043')
  await page.getByRole('option').click()
  await expect(details(page)).toContainText('Sadu for Dana Nasser')
})

test('Delegate prepares a timesheet without correction, approval, or invoice access', async ({ page }) => {
  await page.goto('/')
  await actor(page, 'delegate')
  await expect(button(page, 'Invoices')).toHaveCount(0)
  await button(page, 'Timesheets').click()
  await row(page, 'R-986').click()
  await expect(button(page, 'Request correction')).toHaveCount(0)
  await expect(button(page, 'Approve hours')).toHaveCount(0)
  await button(page, 'Prepare timesheet').click()
  const note = 'Matched store record at closing.'
  await page.getByLabel('Note for owner').fill(note)
  await button(page, 'Submit for approval').click()
  await expect(row(page, 'R-986')).toContainText('Prepared')
  await scenario(page, 'forbidden')
  await expect(page.getByText('403', { exact: true })).toBeVisible()
  await expect(page.getByRole('main')).toHaveCount(0)
  await actor(page, 'owner')
  await button(page, 'Timesheets').click()
  await row(page, 'R-986').click()
  await expect(details(page)).toContainText(note)
  await expect(button(page, 'Request correction')).toBeVisible()
  await expect(button(page, 'Approve hours')).toBeVisible()
})
