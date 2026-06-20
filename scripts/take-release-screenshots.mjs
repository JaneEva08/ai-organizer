import { _electron as electron } from 'playwright'
import fs from 'fs'
import path from 'path'

const ROOT = path.dirname(import.meta.dirname)
const SHOTS = path.join(ROOT, 'docs', 'screenshots')

if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true })

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

async function launchApp() {
  return electron.launch({
    args: [path.join(ROOT, 'src', 'main', 'index.js'), '--dev'],
    env: { ...process.env, NODE_ENV: 'development' },
  })
}

async function shot(win, name) {
  await sleep(800)
  await win.screenshot({ path: path.join(SHOTS, name), fullPage: false })
  console.log('screenshot:', name)
}

const app = await launchApp()
await sleep(2500)

// Находим панель и кликаем "Приложение", чтобы открыть главное окно
const panel = app.windows().find(w => w.url().includes('panel.html'))
if (panel) {
  await panel.setViewportSize({ width: 1280, height: 90 })
  await shot(panel, '05-panel-dark.png')

  try {
    const appBtn = panel.locator('button:has-text("Приложение"), [data-action="open-main"]').first()
    if (await appBtn.count()) await appBtn.click()
  } catch (e) {
    console.log('open-main click failed:', e.message)
  }
}

await sleep(1200)
const wins = app.windows()
console.log('windows:', wins.map(w => ({ url: w.url(), size: w.viewportSize() })))
const main = wins.find(w => w.url().includes('index.html')) || wins.find(w => w.viewportSize()?.width > 500) || wins[0]
if (!main) { console.error('no main window'); await app.close(); process.exit(1) }

await main.waitForLoadState('networkidle')
await main.setViewportSize({ width: 1280, height: 760 })
await main.bringToFront()
await sleep(500)
await shot(main, '01-main-dark.png')

// Открыть первую карточку сферы для скриншота задач
try {
  const card = main.locator('.sphere-card, .card, [class*="sphere"]').first()
  if (await card.count()) {
    await card.click()
    await sleep(600)
    await shot(main, '03-sphere-tasks.png')
  }
} catch (e) {
  console.log('sphere card click failed:', e.message)
}

// Открыть настройки
try {
  const settingsBtn = main.locator('button:has-text("Настройки"), [data-action="settings"]').first()
  if (await settingsBtn.count()) {
    await settingsBtn.click()
    await sleep(600)
    await shot(main, '04-app-settings.png')
  }
} catch (e) {
  console.log('settings click failed:', e.message)
}

await app.close()
console.log('Done. Screenshots saved to', SHOTS)
