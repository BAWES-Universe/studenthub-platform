import { expect, test, type Page } from '@playwright/test'

// Check the actual scroll containers as well as the viewport. A clipped app frame
// can hide a layout error in a sheet even when the document itself fits.
async function fitsPhone(page: Page, screen: string) {
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          await document.fonts.ready
          const width = document.documentElement.clientWidth
          const failures: string[] = []
          for (const box of document.querySelectorAll<HTMLElement>(
            'html,body,.frame,.bar,.entrance,.auth,main,.bottom,.page-heading,.sh-lead,.sh-offers,' +
              '.sh-tools,.sh-summary,.inspector,.inspect-head,.inspect-body,.inspect-actions,dialog[open],.modal-body,.modal-foot',
          )) {
            if (!box.getClientRects().length || box.closest('[inert]')) continue
            const { left, right } = box.getBoundingClientRect()
            if (box.scrollWidth > box.clientWidth + 1 || left < -1 || right > width + 1) {
              failures.push(
                [
                  box.className || box.tagName,
                  box.scrollWidth,
                  box.clientWidth,
                  Math.round(left),
                  Math.round(right),
                ].join(' '),
              )
            }
          }
          return failures
        }),
      { message: screen + ' · horizontal overflow (element, scroll width, visible width, left, right)' },
    )
    .toEqual([])
}

for (const viewport of [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
]) {
  test.describe('Arabic phone · ' + viewport.width + 'px', () => {
    test.use({
      viewport,
      isMobile: true,
      hasTouch: true,
      actionTimeout: 6000,
      locale: 'ar-KW',
      timezoneId: 'Asia/Kuwait',
      reducedMotion: 'reduce',
    })

    test('direct sign-in, application, offer handoff, hours correction and overdue pay', async ({ page }) => {
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const dialog = page.getByRole('dialog')
      const details = page.locator('.inspector')
      const preview = page.locator('[data-preview]')
      const switchTo = async (role: 'worker' | 'recruiter') => {
        await button('إغلاق التفاصيل').tap()
        await expect(details).toHaveCount(0)
        await preview.tap()
        await dialog.locator('[data-role="' + role + '"]').tap()
      }

      await test.step('Discover openings in RTL and recover from an empty search', async () => {
        await page.goto('/')
        await preview.tap()
        await dialog.getByRole('button', { name: 'العربية', exact: true }).tap()
        await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
        await expect(page.locator('html')).toHaveAttribute('lang', 'ar')
        await dialog.getByRole('button', { name: 'إغلاق', exact: true }).tap()
        await expect(button('عرض الفرصة')).toBeVisible()
        await fitsPhone(page, 'Discovery')
        await page.getByRole('searchbox', { name: 'البحث عن فرصة' }).fill('لا توجد وظيفة بهذا الاسم')
        await expect(page.getByText('لا نتائج مطابقة', { exact: true })).toBeVisible()
        await fitsPhone(page, 'Search results')
        await button('مسح الكل').tap()
        await expect(button('عرض الفرصة')).toBeVisible()
      })

      await test.step('Sign in from the link and attach enrollment proof to this application', async () => {
        await preview.tap()
        await button('حالات الدخول والأخطاء والاستثناءات').tap()
        await dialog.locator('[data-case="direct"]').tap()
        await expect(page).toHaveURL(/\/jobs\/R-1042$/)
        await expect(page.locator('.auth')).toContainText('السالمية')
        await expect(page.locator('.auth')).toContainText('3.250 KWD')
        await fitsPhone(page, 'Sign in')
        await button('سجّل الدخول للتقديم').tap()
        await expect(details).toContainText('R-1042')
        await expect(details).toContainText('16:00 – 21:00')
        await expect(details).toContainText('16.250 KWD')
        await fitsPhone(page, 'Opening')
        await button('تقديم الطلب').tap()
        await dialog.getByRole('checkbox').tap()
        await expect(dialog.getByRole('checkbox')).toBeChecked()
        await fitsPhone(page, 'Application confirmation')
        await button('تأكيد التقديم').tap()
        await expect(details).toContainText('استلمنا طلبكِ')
        await expect(details).toContainText('أُرفق الملف الشخصي وإثبات القيد')
        await expect(button('تقديم الطلب')).toHaveCount(0)
        await fitsPhone(page, 'Application progress')
      })

      await test.step('The assigned recruiter can see the proof and offer the same shift', async () => {
        await switchTo('recruiter')
        await page.locator('main [data-row="R-1042"]').tap()
        await expect(details).toContainText('نور سالم')
        await expect(details).toContainText('أُرفق مرجع شهادة القيد')
        await fitsPhone(page, 'Application review')
        await button('إضافة إلى القائمة المختصرة').tap()
        await button('إعداد عرض العمل').tap()
        await expect(dialog).toContainText('3.250 KWD')
        await button('تأكيد العرض').tap()
        await expect(details).toContainText('بانتظار قبول المتقدّم')
      })

      await test.step('Accept, clock in and out, then request corrected hours', async () => {
        await switchTo('worker')
        await button('مراجعة العرض').tap()
        await expect(details).toContainText('R-1042')
        await button('قبول العرض').tap()
        await fitsPhone(page, 'Offer confirmation')
        await button('تأكيد التعيين').tap()
        await button('عرض الوردية').tap()
        await expect(details).toContainText('R-1042')
        await button('تسجيل الحضور').tap()
        await button('تسجيل الانصراف').tap()
        const hours = dialog.getByLabel('ساعات العمل الفعلية')
        await expect(hours).toHaveValue('5')
        await hours.fill('٤٫٧٥')
        await fitsPhone(page, 'Hours submission')
        await button('إرسال الساعات').tap()
        await expect(details).toContainText('4.75')
        await button('تعديل الساعات').tap()
        await button('إضافة ١٥ دقيقة').tap()
        await expect(hours).toHaveValue('5')
        await expect(button('طلب تعديل')).toBeDisabled()
        await dialog.getByLabel('سبب التعديل').fill('استمر العمل ربع ساعة إضافية')
        await fitsPhone(page, 'Hours correction')
        await button('طلب تعديل').tap()
        await expect(details).toContainText('استمر العمل ربع ساعة إضافية')
        await expect(details).toContainText('سيراجع فريق العمليات')
        await fitsPhone(page, 'Correction pending')
      })

      await test.step('Check an overdue payment and submit a support case', async () => {
        await button('إغلاق التفاصيل').tap()
        await button('أجوري').tap()
        await expect(page.getByRole('heading', { name: 'أجوري', exact: true })).toBeVisible()
        await fitsPhone(page, 'Earnings')
        await page.locator('main [data-row="R-972"]').tap()
        await expect(details).toContainText('تأخّر صرف الأجر')
        await fitsPhone(page, 'Overdue pay')
        await button('استفسار عن الأجر').tap()
        await dialog.getByLabel('ما المشكلة؟').fill('متى سيصل أجر الوردية؟')
        await button('فتح بلاغ للدعم').tap()
        await expect(details).toContainText('متى سيصل أجر الوردية؟')
        await expect(details).toContainText('مفتوح')
        await expect(button('استفسار عن الأجر')).toHaveCount(0)
        await fitsPhone(page, 'Payment support')
      })
      expect(errors).toEqual([])
    })
  })
}

test.describe('Arabic phone · public link and document access', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    actionTimeout: 6000,
    locale: 'ar-KW',
    timezoneId: 'Asia/Kuwait',
    reducedMotion: 'reduce',
  })

  test('a fresh public link retains its specific opening through sign-in in dark mode', async ({ page }) => {
    await page.goto('/#/jobs/R-1041')
    await page.getByRole('button', { name: 'Dark mode' }).tap()
    await page.getByRole('button', { name: 'العربية' }).tap()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(page.locator('.auth')).toContainText('مساعد استوديو')
    await expect(page.locator('.auth')).toContainText('4.000 KWD')
    await fitsPhone(page, 'Public link')
    await page.getByRole('button', { name: 'سجّل الدخول للتقديم' }).tap()
    await expect(page).toHaveURL(/#\/discover\/R-1041$/)
    await expect(page.locator('.inspector')).toContainText('مساعد استوديو')
    await expect(page.locator('.inspector')).toContainText('20.000 KWD')
    await fitsPhone(page, 'Signed-in deep link')
  })

  for (const [scenario, notice] of [
    ['offline', 'خدمة المستندات غير متاحة'],
    ['missing', 'إثبات القيد غير مرفق'],
  ]) {
    test(scenario + ' proof still allows a profile-only application and withdrawal', async ({ page }) => {
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const dialog = page.getByRole('dialog')
      const details = page.locator('.inspector')
      await page.goto('/')
      await page.locator('[data-preview]').tap()
      await dialog.getByRole('button', { name: 'العربية' }).tap()
      await button('حالات الدخول والأخطاء والاستثناءات').tap()
      await dialog.locator('[data-case="' + scenario + '"]').tap()
      await expect(page.getByRole('main')).toContainText(notice)
      await fitsPhone(page, 'My profile')
      await button('استكشاف الفرص').tap()
      await button('عرض الفرصة').tap()
      await expect(details).toContainText(notice)
      await button('تقديم الطلب').tap()
      await expect(dialog).toContainText(notice)
      await expect(dialog.getByRole('checkbox')).toHaveCount(0)
      await fitsPhone(page, 'Missing proof')
      await button('تأكيد التقديم').tap()
      await expect(details).toContainText('الملف الشخصي فقط')
      await button('سحب الطلب').tap()
      await button('تأكيد السحب').tap()
      await expect(details).toContainText('تم سحب الطلب')
      await expect(button('تقديم الطلب')).toHaveCount(0)
    })
  }
})
