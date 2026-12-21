import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

const square = (x: number, w: number, h: number): string =>
  [
    [x, 0, x + w, 0],
    [x + w, 0, x + w, h],
    [x + w, h, x, h],
    [x, h, x, 0],
  ]
    .map(([ax, ay, bx, by]) => `0\nLINE\n8\n0\n10\n${ax}\n20\n${ay}\n11\n${bx}\n21\n${by}\n`)
    .join('')
const dxf = (body: string, units?: number): string =>
  (units == null ? '' : `0\nSECTION\n2\nHEADER\n9\n$INSUNITS\n70\n${units}\n0\nENDSEC\n`) + `0\nSECTION\n2\nENTITIES\n${body}0\nENDSEC\n0\nEOF\n`
const many = dxf(Array.from({ length: 40 }, (_, i) => square(i * 200, 30 + i * 3, 50 + ((i * 37) % 90))).join(''))
const single = dxf(square(0, 5, 400))

const load = (page: Page, name: string, text: string) => page.setInputFiles('#file-input', { name, mimeType: 'application/dxf', buffer: Buffer.from(text) })
/** Settings in the closed drawer cannot be typed into. */
const set = (page: Page, id: string, value: string) => page.locator('#' + id).evaluate((el, v) => void ((el as HTMLInputElement).value = v), value)
const stats = (page: Page) => page.locator('#stats')
const improving = (page: Page) => expect(page.locator('#nest-busy-text')).toContainText('improving', { timeout: 30_000 })

let errors: string[]
test.beforeEach(async ({ page }) => {
  errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto('/')
  await page.selectOption('#opt-sheet-mode', 'wh')
})
test.afterEach(() => expect(errors).toEqual([]))

test('replacing the files stops the nest in progress, and the next nest is of the new parts', async ({ page }) => {
  await load(page, 'many.dxf', many)
  await set(page, 'opt-resolution', '0.15') // slow first passes
  await page.click('#nest-btn')
  await expect(page.locator('#nest-busy')).toBeVisible()
  await page.click('#clear-parts')
  await expect(page.locator('#nest-busy')).toBeHidden()
  await load(page, 'single.dxf', single)
  await page.waitForTimeout(3000) // the old nest took about 2 s
  await expect(page.locator('#result-section')).toBeHidden()
  await set(page, 'opt-resolution', '')
  await page.click('#nest-btn')
  await expect(stats(page)).toContainText('1 / 1 parts')
})

test('adding a file while improving stops that nest too', async ({ page }) => {
  await load(page, 'many.dxf', many)
  await set(page, 'opt-attempts', '100000')
  await page.click('#nest-btn')
  await improving(page)
  await load(page, 'single.dxf', single)
  await expect(page.locator('#nest-busy')).toBeHidden()
  await expect(page.locator('#messages')).toContainText('nest in progress was stopped')
  await expect(page.locator('#part-count')).toHaveText('41')
  // Cancel works on the next nest: nothing of the old one is left behind.
  await page.click('#nest-btn')
  await improving(page)
  await page.click('#cancel-btn')
  await expect(page.locator('#nest-busy')).toBeHidden()
  await expect(stats(page)).toContainText('41 / 41 parts')
})

test('the Parts tab stays while the nest improves', async ({ page }) => {
  await load(page, 'many.dxf', many)
  await set(page, 'opt-attempts', '100000')
  await page.click('#nest-btn')
  await improving(page)
  const before = await stats(page).textContent()
  await page.click('#tab-parts')
  // Until an improvement has been shown (the statistics change with it).
  await expect(stats(page)).not.toHaveText(before!, { timeout: 40_000 })
  await expect(page.locator('#tab-parts')).toHaveClass(/active/)
  await page.click('#cancel-btn')
  await expect(page.locator('#nest-busy')).toBeHidden()
  await expect(page.locator('#tab-parts')).toHaveClass(/active/)
})

for (const key of ['Enter', 'Space']) {
  test(`${key} on the drop zone opens the file picker`, async ({ page }) => {
    await page.focus('#drop')
    const chooser = page.waitForEvent('filechooser', { timeout: 5000 })
    await page.keyboard.press(key)
    await chooser
  })
}

test('a file dropped anywhere on the page is loaded', async ({ page }) => {
  const data = await page.evaluateHandle((text) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([text], 'single.dxf'))
    return transfer
  }, single)
  await page.dispatchEvent('#view', 'dragover', { dataTransfer: data })
  await expect(page.locator('#drop')).toHaveClass(/dragover/)
  await page.dispatchEvent('#view', 'drop', { dataTransfer: data })
  await expect(page.locator('#part-count')).toHaveText('1')
  await expect(page.locator('#drop')).not.toHaveClass(/dragover/)
})

test('files in different units, and lines drawn twice, are pointed out', async ({ page }) => {
  await load(page, 'mm.dxf', dxf(square(0, 50, 50) + square(0, 50, 50), 4))
  await expect(page.locator('#messages')).toContainText('4 lines or outlines were drawn twice')
  await expect(page.locator('#part-count')).toHaveText('1')
  await load(page, 'inch.dxf', dxf(square(0, 5, 5), 1))
  await expect(page.locator('#messages')).toContainText('mm in millimetres; inch in inches')
})

test('a file that cannot be read leaves the nest on screen', async ({ page }) => {
  await load(page, 'single.dxf', single)
  await page.click('#nest-btn')
  await expect(stats(page)).toContainText('1 / 1 parts')
  await load(page, 'broken.dxf', 'not a drawing')
  await expect(page.locator('#messages')).toContainText('no supported entities found')
  await expect(page.locator('#result-section')).toBeVisible()
})
