require('dotenv').config()
const { app, BrowserWindow, ipcMain, screen, shell, Tray, Menu, nativeImage, dialog } = require('electron')
const path   = require('path')
const fs     = require('fs')
const Anthropic = require('@anthropic-ai/sdk')
const OpenAI    = require('openai')
const { restoreWorkArea } = require('./appbar')

const CHAT_HISTORY_LIMIT = 100  // максимум сообщений, сохраняемых в файле

// Слова-маркеры, которые пользователь использует, чтобы попросить запомнить факт.
// Если в сообщении есть такой маркер — сохраняем весь текст факта.
const MEMORY_KEYWORDS = ['запомни', 'запомнишь', 'запомнить', 'запоминай', 'remember', 'memorize']

// ─── ПУТИ К ДАННЫМ / РЕСУРСАМ ───────────────────────────────────────────────
// В разработке используем папки проекта.
// В упакованном приложении:
//   - установщик (NSIS) — данные пользователя хранятся в %APPDATA% (app.getPath('userData')),
//     чтобы при обновлении установщика они не затирались.
//   - portable-версия — данные лежат в папке рядом с .exe, т.к. приложение не "устанавливается".
// Ресурсы (иконки, звуки) всегда берутся из process.resourcesPath в production.
const isDev = process.env.NODE_ENV === 'development' || process.argv.includes('--dev')
const isPortable = !isDev && process.env.PORTABLE_EXECUTABLE_DIR

function appDataDir() {
  if (isDev) return path.join(__dirname, '../../data')
  if (isPortable) return path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'ai-organizer-data')
  return path.join(app.getPath('userData'), 'data')
}

function appAssetsDir() {
  return isDev ? path.join(__dirname, '../../assets') : path.join(process.resourcesPath, 'assets')
}

function dataPath(...segs)   { return path.join(appDataDir(),  ...segs) }
function assetsPath(...segs) { return path.join(appAssetsDir(), ...segs) }

function ensureDataDir() {
  const dir = appDataDir()
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

const TASKS_DIR         = dataPath('tasks')
const REMINDERS_FILE    = dataPath('reminders.json')
const TASKS_HISTORY_DIR = dataPath('tasks-history')
const PANEL_STATE_FILE  = dataPath('panel-state.json')
const CHAT_HISTORY_FILE = dataPath('chat-history.json')
const AGENT_MEMORY_FILE = dataPath('agent-memory.json')
const AGENT_SETTINGS_FILE = dataPath('agent-settings.json')
const SPHERES_FILE        = dataPath('spheres.json')
const ONBOARDING_FLAG_FILE = dataPath('onboarding-done.json')

// Иконки/названия для уже существующих (легаси) id сфер — используются только
// при миграции старой пятисферной структуры данных в spheres.json.
const LEGACY_SPHERE_META = {
  work:     { icon: '💼', name: 'Работа' },
  study:    { icon: '📚', name: 'Учёба' },
  family:   { icon: '👨‍👩‍👧', name: 'Семья' },
  social:   { icon: '📱', name: 'Соцсети' },
  business: { icon: '🚀', name: 'Бизнес' },
}

// Дефолт для полностью нового пользователя — 3 универсальные сферы вместо старых 5.
const DEFAULT_SPHERES = [
  { id: 'work',     icon: '💼', name: 'Работа',        visible: true },
  { id: 'personal', icon: '🏠', name: 'Семья/Личное',  visible: true },
  { id: 'study',    icon: '📚', name: 'Учёба',         visible: true },
]

// При первом запуске создаём пустые JSON-файлы, чтобы пользователь
// начинал с чистого состояния (без чужих задач/истории).
function initEmptyDataFiles() {
  if (!fs.existsSync(REMINDERS_FILE)) writeJsonAtomic(REMINDERS_FILE, [])
  if (!fs.existsSync(CHAT_HISTORY_FILE)) writeJsonAtomic(CHAT_HISTORY_FILE, [])
  if (!fs.existsSync(AGENT_MEMORY_FILE)) writeJsonAtomic(AGENT_MEMORY_FILE, [])
  if (!fs.existsSync(PANEL_STATE_FILE)) writeJsonAtomic(PANEL_STATE_FILE, { orientation: 'horizontal', bounds: {}, visible: true, sound: { mode: 'beep', filePath: null } })
  const sphereIds = loadSpheres().map(s => s.id)
  sphereIds.forEach(id => {
    const file = path.join(TASKS_DIR, `${id}.json`)
    if (!fs.existsSync(file)) writeJsonAtomic(file, [])
  })
  const histDir = TASKS_HISTORY_DIR
  if (!fs.existsSync(histDir)) fs.mkdirSync(histDir, { recursive: true })
  sphereIds.forEach(id => {
    const file = path.join(histDir, `${id}.json`)
    if (!fs.existsSync(file)) writeJsonAtomic(file, [])
  })
  if (!fs.existsSync(ONBOARDING_FLAG_FILE)) writeJsonAtomic(ONBOARDING_FLAG_FILE, { done: false })
}

// Атомарная запись JSON: сначала во временный файл, потом rename — чтобы
// крэш/обрыв питания посреди записи не оставлял повреждённый (обрезанный) JSON.
function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmpPath, filePath)
}

// ─── СФЕРЫ ЖИЗНИ (data/spheres.json) ──────────────────────────────────────
// Источник правды для списка сфер. Раньше был зашит как константа SPHERE_IDS;
// теперь читается/пишется в файл, чтобы пользователь мог переименовывать,
// добавлять и удалять сферы, а не только переключать видимость 5 фиксированных.
function loadSpheres() {
  if (fs.existsSync(SPHERES_FILE)) {
    try {
      const list = JSON.parse(fs.readFileSync(SPHERES_FILE, 'utf8'))
      if (Array.isArray(list) && list.length) return list
    } catch(e) {
      console.warn('loadSpheres — повреждённый JSON:', e.message)
    }
  }

  // Файла нет (первый запуск новой версии) — либо мигрируем уже существующие
  // файлы задач (апгрейд со старой версии), либо сидим дефолт для чистого пользователя.
  let seeded = null
  if (fs.existsSync(TASKS_DIR)) {
    const ids = fs.readdirSync(TASKS_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => f.replace(/\.json$/, ''))
    if (ids.length) {
      seeded = ids.map(id => {
        const meta = LEGACY_SPHERE_META[id] || { icon: '⭐', name: id }
        return { id, icon: meta.icon, name: meta.name, visible: true }
      })
    }
  }
  if (!seeded) seeded = DEFAULT_SPHERES.map(s => ({ ...s }))

  writeJsonAtomic(SPHERES_FILE, seeded)
  return seeded
}

function saveSpheres(list) {
  if (!Array.isArray(list)) return null
  const cleaned = list
    .filter(s => s && typeof s.id === 'string' && s.id.trim() && typeof s.name === 'string' && s.name.trim())
    .map(s => ({ id: s.id.trim(), icon: s.icon || '⭐', name: s.name.trim(), visible: s.visible !== false }))
  if (!cleaned.length) return null

  writeJsonAtomic(SPHERES_FILE, cleaned)
  // Гарантируем файл задач для каждой сферы из нового списка.
  cleaned.forEach(s => {
    const file = path.join(TASKS_DIR, `${s.id}.json`)
    if (!fs.existsSync(file)) writeJsonAtomic(file, [])
  })
  return cleaned
}

function deleteSphere(id) {
  const remaining = loadSpheres().filter(s => s.id !== id)
  writeJsonAtomic(SPHERES_FILE, remaining)
  const taskFile = path.join(TASKS_DIR, `${id}.json`)
  if (fs.existsSync(taskFile)) fs.unlinkSync(taskFile)
  const histFile = path.join(TASKS_HISTORY_DIR, `${id}.json`)
  if (fs.existsSync(histFile)) fs.unlinkSync(histFile)
  return remaining
}

function getSphereIds() { return loadSpheres().map(s => s.id) }

// ─── ANTHROPIC CLIENT ──────────────────────────────────────────────────────
// Настройки агента (модель, прокси, токен, лимиты) хранятся в
// data/agent-settings.json и могут меняться через UI. Берём их оттуда,
// а из process.env — только при самом первом запуске.

const DEFAULT_ANTHROPIC_MODELS = ['claude-sonnet-4-6', 'claude-opus-4-8', 'claude-sonnet-4-5', 'claude-haiku-4-5']

const DEFAULT_AGENT_SETTINGS = {
  version:         3,
  model:           process.env.CLAUDE_MODEL || 'claude-sonnet-4-6',
  maxTokens:       4000,
  historyLimit:    20,
  temperature:     0.7,
  maxInputChars:   4000,
  showModelInChat: true,
  providers:       {},
}

// При первом запуске создаём дефолтный профиль из .env (только если есть ключ)
function buildDefaultProvidersFromEnv() {
  const baseUrl   = process.env.ANTHROPIC_BASE_URL || ''
  const authToken = process.env.ANTHROPIC_AUTH_TOKEN || ''
  if (!baseUrl || !authToken) return {}
  const family = baseUrl.includes('anthropic.com') ? 'anthropic' : 'openai'
  return {
    imported: {
      name:      'Импортированный',
      baseUrl,
      authToken,
      families:  [family],
      models:    family === 'anthropic' ? [...DEFAULT_ANTHROPIC_MODELS] : [],
      default:   true,
    }
  }
}

// Утилита: валидируем families
function sanitizeFamilies(arr) {
  if (!Array.isArray(arr)) return ['anthropic', 'openai']
  const allowed = arr.filter(f => f === 'anthropic' || f === 'openai')
  return allowed.length ? Array.from(new Set(allowed)) : ['anthropic', 'openai']
}

// Миграция v1 → v2: top-level baseUrl+authToken → один провайдер
function migrateAgentSettingsV1ToV2(raw) {
  if (!raw || typeof raw !== 'object') return raw
  if (raw.version === 2) return raw
  if (raw.providers && typeof raw.providers === 'object' && Object.keys(raw.providers).length) {
    return { ...raw, version: 2 }
  }
  const baseUrl   = typeof raw.baseUrl   === 'string' ? raw.baseUrl   : ''
  const authToken = typeof raw.authToken === 'string' ? raw.authToken : ''
  const id = 'imported'
  return {
    version:      2,
    providers:    baseUrl && authToken ? {
      [id]: {
        name:      'Импортированный',
        baseUrl,
        authToken,
        families:  ['anthropic', 'openai'],
        default:   true,
      }
    } : {},
    model:           raw.model           || DEFAULT_AGENT_SETTINGS.model,
    customModels:    Array.isArray(raw.customModels) ? raw.customModels : [],
    maxTokens:       raw.maxTokens       || DEFAULT_AGENT_SETTINGS.maxTokens,
    historyLimit:    raw.historyLimit    || DEFAULT_AGENT_SETTINGS.historyLimit,
    temperature:     typeof raw.temperature === 'number' ? raw.temperature : DEFAULT_AGENT_SETTINGS.temperature,
    maxInputChars:   raw.maxInputChars   || DEFAULT_AGENT_SETTINGS.maxInputChars,
    showModelInChat: raw.showModelInChat !== undefined ? !!raw.showModelInChat : true,
  }
}

// Миграция v2 → v3: модели переезжают внутрь профилей
function migrateAgentSettingsV2ToV3(raw) {
  if (!raw || typeof raw !== 'object') return raw
  if ((raw.version || 0) >= 3) return raw

  const providers = {}
  for (const [id, p] of Object.entries(raw.providers || {})) {
    const families = sanitizeFamilies(p.families)
    const explicitModels = Array.isArray(p.allModels) && p.allModels.length
      ? p.allModels
      : (Array.isArray(p.models) ? p.models : [])
    let models = explicitModels.filter(m => typeof m === 'string' && m.trim())
    // При миграции заполняем дефолтный набор Anthropic моделей, чтобы сохранить работу
    if (!models.length && families.includes('anthropic')) {
      models = [...DEFAULT_ANTHROPIC_MODELS]
    }
    providers[id] = {
      name:     p.name     || id,
      baseUrl:  p.baseUrl  || '',
      authToken:p.authToken || '',
      families,
      models,
      default:  !!p.default,
    }
  }

  // Глобальные customModels распределяем по подходящим профилям
  const customModels = Array.isArray(raw.customModels) ? raw.customModels : []
  for (const m of customModels) {
    if (typeof m !== 'string' || !m.trim()) continue
    const family = modelFamily(m)
    const target = Object.entries(providers).find(([, p]) => p.families.includes(family))
    if (target) {
      const [, p] = target
      if (!p.models.includes(m)) p.models.push(m)
    }
  }

  return {
    version:         3,
    model:           raw.model           || DEFAULT_AGENT_SETTINGS.model,
    maxTokens:       raw.maxTokens       || DEFAULT_AGENT_SETTINGS.maxTokens,
    historyLimit:    raw.historyLimit    || DEFAULT_AGENT_SETTINGS.historyLimit,
    temperature:     typeof raw.temperature === 'number' ? raw.temperature : DEFAULT_AGENT_SETTINGS.temperature,
    maxInputChars:   raw.maxInputChars   || DEFAULT_AGENT_SETTINGS.maxInputChars,
    showModelInChat: raw.showModelInChat !== undefined ? !!raw.showModelInChat : true,
    providers,
  }
}

function loadAgentSettings() {
  try {
    if (!fs.existsSync(AGENT_SETTINGS_FILE)) {
      const defaults = { ...DEFAULT_AGENT_SETTINGS, providers: buildDefaultProvidersFromEnv() }
      try { writeJsonAtomic(AGENT_SETTINGS_FILE, defaults) } catch (e) {}
      return defaults
    }

    const raw = JSON.parse(fs.readFileSync(AGENT_SETTINGS_FILE, 'utf8'))
    const version = raw.version || 0

    if (version < 2) {
      const v2 = migrateAgentSettingsV1ToV2(raw)
      const v3 = migrateAgentSettingsV2ToV3(v2)
      const result = { ...DEFAULT_AGENT_SETTINGS, ...v3, providers: v3.providers || {} }
      try { writeJsonAtomic(AGENT_SETTINGS_FILE, result) } catch (e) {}
      return result
    }

    if (version < 3) {
      const v3 = migrateAgentSettingsV2ToV3(raw)
      const result = { ...DEFAULT_AGENT_SETTINGS, ...v3, providers: v3.providers || {} }
      try { writeJsonAtomic(AGENT_SETTINGS_FILE, result) } catch (e) {}
      return result
    }

    return { ...DEFAULT_AGENT_SETTINGS, ...raw, providers: raw.providers || {} }
  } catch(e) {
    console.warn('agent-settings.json повреждён, дефолты:', e.message)
    return { ...DEFAULT_AGENT_SETTINGS, providers: buildDefaultProvidersFromEnv() }
  }
}

function saveAgentSettings(s) {
  try { writeJsonAtomic(AGENT_SETTINGS_FILE, s) } catch(e) { console.warn('saveAgentSettings:', e.message) }
}

let agentSettings = loadAgentSettings()

// ── Мульти-провайдер ────────────────────────────────────────────────────
// По имени модели решаем, какой SDK использовать.
// claude-* → Anthropic-SDK; всё остальное (gpt-*, o1*, o3*, codex-*, gemini-*, llama-*, deepseek-* и т.д.)
// → OpenAI-совместимый (через OpenAI-SDK; почти все современные провайдеры его поддерживают).
function modelFamily(model) {
  const m = (model || '').toLowerCase().trim()
  if (m.startsWith('claude-')) return 'anthropic'
  return 'openai'
}

// Ищем провайдера для модели.
// 1. Если передан preferId и у этого провайдера модель явно назначена — используем его.
// 2. Провайдер, в котором модель явно назначена.
// 3. Если передан preferId без exact-модели — считаем, что пользователь хочет его использовать,
//    но модель может не совпадать с поддерживаемыми; возвращаем ошибку.
function pickProviderForModel(model, providers, preferId) {
  const list = providers && typeof providers === 'object' ? Object.entries(providers) : []
  if (!list.length) return null

  // 1. preferId + exact match
  if (preferId && providers[preferId]) {
    const p = providers[preferId]
    if (Array.isArray(p.models) && p.models.includes(model)) {
      return { providerId: preferId, family: modelFamily(model), provider: p }
    }
  }

  // 2. exact match
  const exactCandidates = list.filter(([, p]) => Array.isArray(p.models) && p.models.includes(model))
  if (exactCandidates.length) {
    const def = exactCandidates.find(([, p]) => p.default)
    if (def) return { providerId: def[0], family: modelFamily(model), provider: def[1] }
    return { providerId: exactCandidates[0][0], family: modelFamily(model), provider: exactCandidates[0][1] }
  }

  // 3. preferId без exact — ошибка: модель не назначена этому профилю
  if (preferId && providers[preferId]) {
    const p = providers[preferId]
    const supported = Array.isArray(p.models) && p.models.length ? p.models.join(', ') : '—'
    const err = new Error(`Профиль не поддерживает модель «${model}». Доступные модели: ${supported}`)
    err.code = 'MODEL_NOT_SUPPORTED_BY_PROVIDER'
    throw err
  }

  // 4. fallback на default/первый профиль только если его models пусты или включают модель
  const def = list.find(([, p]) => p.default)
  const fallback = def || list[0]
  if (fallback) {
    const p = fallback[1]
    if (!Array.isArray(p.models) || !p.models.length || p.models.includes(model)) {
      const m = model || p.models?.[0] || agentSettings.model || 'claude-sonnet-4-6'
      return { providerId: fallback[0], family: modelFamily(m), provider: p }
    }
  }
  return null
}

// Текущий активный провайдер — default или первый
function activeProvider() {
  const providers = agentSettings.providers || {}
  return pickProviderForModel(agentSettings.model, providers)
}
function activeProviderFrom(providers) {
  const list = providers && typeof providers === 'object' ? Object.entries(providers) : []
  if (!list.length) return null
  const def = list.find(([, p]) => p.default)
  if (def) return { providerId: def[0], provider: def[1] }
  return { providerId: list[0][0], provider: list[0][1] }
}

function normalizeOpenAIBaseURL(url) {
  // OpenAI SDK v4+ ожидает, что baseURL заканчивается на /v1.
  // Без этого запрос уходит на /chat/completions и многие прокси возвращают HTML вместо JSON.
  if (!url) return undefined
  const trimmed = url.replace(/\/+$/, '')
  if (trimmed.endsWith('/v1')) return trimmed
  return trimmed + '/v1'
}

function createClientForProvider(providerId, model) {
  const p = agentSettings.providers?.[providerId]
  if (!p) throw new Error(`Провайдер "${providerId}" не найден`)
  const baseURL = (p.baseUrl || '').replace(/\/+$/, '')
  const apiKey  = p.authToken || ''
  const family  = modelFamily(model) || p.families?.[0] || 'anthropic'
  if (family === 'anthropic') {
    return { kind: 'anthropic', client: new Anthropic({ apiKey, baseURL }), providerId }
  }
  return {
    kind: 'openai',
    client: new OpenAI({ apiKey, baseURL: normalizeOpenAIBaseURL(baseURL) }),
    providerId,
  }
}

let llm = (() => {
  const a = activeProvider()
  return a ? createClientForProvider(a.providerId, agentSettings.model) : { kind: 'anthropic', client: new Anthropic() }
})()

// Единый фасад: вернёт { text, model, providerId }
// model может быть передан явно; если нет — берётся agentSettings.model.
// preferProviderId — если несколько провайдеров подходят, выбрать этот.
async function chatCompletion({ system, history, maxTokens, temperature, model, preferProviderId }) {
  const m = (model || agentSettings.model || '').trim()
  if (!m) throw new Error('Модель не выбрана')
  let pick
  try {
    pick = pickProviderForModel(m, agentSettings.providers, preferProviderId)
  } catch (e) {
    throw e
  }
  if (!pick) {
    const family = modelFamily(m)
    const active = activeProvider()
    if (active) {
      const p = active.provider
      const supported = Array.isArray(p.models) && p.models.length ? p.models.join(', ') : '—'
      throw new Error(`Активный профиль «${p.name || active.providerId}» не поддерживает модель «${m}». Доступные модели: ${supported}. Выбери другую модель или сделай активным другой профиль.`)
    }
    throw new Error(`Нет провайдера для модели «${m}» (${family}). Добавь профиль с этой моделью.`)
  }
  const wrapper = createClientForProvider(pick.providerId, m)
  llm = wrapper
  if (wrapper.kind === 'anthropic') {
    const r = await wrapper.client.messages.create({
      model:      m,
      max_tokens: maxTokens,
      temperature,
      system:     system || undefined,
      messages:   history,
    })
    // Anthropic может вернуть текст и/или блоки tool_use. Переводим tool_use в
    // псевдо-инструмент JSON, чтобы рендерер мог выполнить их так же, как текстовые JSON-вызовы.
    let textParts = []
    let toolParts = []
    for (const b of (r.content || [])) {
      if (b.type === 'text' && b.text) textParts.push(b.text)
      else if (b.type === 'tool_use' && b.name) {
        toolParts.push({ tool: b.name, arguments: b.input || {} })
      }
    }
    let text = textParts.join('\n')
    if (toolParts.length) {
      text = (text + '\n\n' + JSON.stringify(toolParts)).trim()
    }
    return { text, model: r.model || m, providerId: pick.providerId }
  }
  const msgs = []
  if (system) msgs.push({ role: 'system', content: system })
  for (const h of history) msgs.push({ role: h.role, content: h.content })
  const r = await wrapper.client.chat.completions.create({
    model:      m,
    max_tokens: maxTokens,
    temperature,
    messages:   msgs,
  })
  // OpenAI SDK при неверном baseURL может вернуть HTML-страницу вместо JSON,
  // тогда r — строка и choices отсутствует. Ловим это и даём понятную ошибку.
  if (!r || typeof r !== 'object' || !Array.isArray(r.choices)) {
    throw new Error('Провайдер вернул неожиданный ответ. Проверь Base URL: для OpenAI-совместимых API он обычно заканчивается на /v1.')
  }
  const msg = r.choices?.[0]?.message || {}
  let text = msg.content || ''
  // Некоторые модели возвращают пустой content, но есть reasoning/thinking.
  if (!text.trim()) {
    text = msg.reasoning_content || msg.thinking || ''
  }
  return { text, model: r.model || m, providerId: pick.providerId }
}

let panelWindow     = null
let mainWindow      = null
let agentWin        = null
let agentWinSphereId= null
let launcherManagerWin = null
let pomoPopupWin    = null
let pomoDoneWin     = null
const launcherGroupWins = new Map()   // groupId → BrowserWindow
const PANEL_H_COLLAPSED  = 52
const PANEL_W_VERTICAL   = 56
const PANEL_H_VERTICAL   = 560   // дефолтная высота вертикального виджета
// Мин. размеры (только для вертикали — горизонталь фиксированная полоска)
const PANEL_MIN_W_VERTICAL = 80
const PANEL_MIN_H_VERTICAL = 320
const AGENT_WIN_W        = 300
const AGENT_WIN_H        = 530
const LAUNCHER_MANAGER_W = 360
const LAUNCHER_MANAGER_H = 400
const LAUNCHER_GROUP_W   = 280
const LAUNCHER_GROUP_H   = 420
const POMO_POPUP_W       = 290
const POMO_POPUP_H       = 440

// ─── СОСТОЯНИЕ ПАНЕЛИ (между запусками) ───────────────────────────────────
// Ориентация, позиция (раздельно для каждой ориентации), видимость,
// настройки звука окончания помодоро. Записывается атомарно при изменениях.
const DEFAULT_PANEL_STATE = {
  orientation: 'horizontal',     // 'horizontal' | 'vertical'
  bounds: {
    horizontal: { x: 0, y: 0, width: 0, height: 0 },  // дефолт: вся ширина, внизу
    vertical:   { x: 0, y: 0, width: 0, height: 0 },  // дефолт: 56×560 слева
  },
  visible:     true,
  sound:       { mode: 'beep', filePath: null },    // 'beep' | 'file'
}

// Папка для пользовательских звуков (рядом с assets/)
const SOUNDS_DIR  = assetsPath('sounds')
const SOUND_EXT_ALLOWED = ['.wav', '.mp3', '.ogg', '.m4a']

function loadPanelState() {
  const defaults = JSON.parse(JSON.stringify(DEFAULT_PANEL_STATE))
  try {
    if (!fs.existsSync(PANEL_STATE_FILE)) return defaults
    const raw = JSON.parse(fs.readFileSync(PANEL_STATE_FILE, 'utf8'))
    return {
      orientation: raw.orientation === 'vertical' ? 'vertical' : 'horizontal',
      bounds: normalizeBounds(raw.bounds),
      visible:     raw.visible !== false,
      sound: (raw.sound && typeof raw.sound === 'object')
        ? { mode: raw.sound.mode === 'file' ? 'file' : 'beep', filePath: typeof raw.sound.filePath === 'string' ? raw.sound.filePath : null }
        : { ...defaults.sound },
    }
  } catch(e) {
    console.warn('panel-state.json повреждён, дефолты:', e.message)
    return defaults
  }
}

// Миграция со старого формата bounds: единый объект → { horizontal, vertical }
// На случай апгрейда — старый файл с одним bounds считаем дефолтом для обоих.
function normalizeBounds(raw) {
  const def = JSON.parse(JSON.stringify(DEFAULT_PANEL_STATE.bounds))
  if (!raw || typeof raw !== 'object') return def
  // Новый формат: { horizontal: {...}, vertical: {...} }
  if (raw.horizontal || raw.vertical) {
    return {
      horizontal: pickBounds(raw.horizontal, def.horizontal),
      vertical:   pickBounds(raw.vertical,   def.vertical),
    }
  }
  // Старый формат: плоский { x, y, width, height } — игнорируем, чтобы старый
  // широкий размер горизонтали не утек в вертикаль. Пусть каждая ориентация
  // стартует со своего дефолта.
  return def
}

function pickBounds(b, fallback) {
  if (!b || typeof b !== 'object') return { ...fallback }
  return {
    x:      Number.isFinite(b.x)      ? b.x      : fallback.x,
    y:      Number.isFinite(b.y)      ? b.y      : fallback.y,
    width:  Number.isFinite(b.width)  ? b.width  : fallback.width,
    height: Number.isFinite(b.height) ? b.height : fallback.height,
  }
}

let panelState = loadPanelState()

// ─── ПАНЕЛЬ ────────────────────────────────────────────────────────────────

function savePanelState() {
  try { writeJsonAtomic(PANEL_STATE_FILE, panelState) } catch(e) { console.warn('savePanelState:', e.message) }
}

// Вычислить bounds по ориентации, при необходимости — поправить, чтобы
// панель не оказалась за пределами экрана (смена разрешения и т.п.)
//
// Размеры хранятся РАЗДЕЛЬНО для каждой ориентации: bounds.horizontal и
// bounds.vertical. Так размер одной не «утекает» в другую при переключении.
function computePanelBounds() {
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workArea
  const isVertical = panelState.orientation === 'vertical'

  // Сохранённый размер ТЕКУЩЕЙ ориентации
  const saved = (panelState.bounds && panelState.bounds[panelState.orientation]) || {}
  const hasSavedSize = saved.width > 0 && saved.height > 0

  // Дефолты
  const defW = isVertical ? PANEL_W_VERTICAL : sw
  const defH = isVertical ? Math.min(PANEL_H_VERTICAL, sh - 40) : PANEL_H_COLLAPSED

  // Мин. размеры
  const minW = isVertical ? PANEL_MIN_W_VERTICAL : sw
  const minH = isVertical ? PANEL_MIN_H_VERTICAL : PANEL_H_COLLAPSED

  let wantW = hasSavedSize ? saved.width  : defW
  let wantH = hasSavedSize ? saved.height : defH

  // Для горизонтали ширина всегда = ширине экрана, высота всегда = 52
  if (!isVertical) {
    wantW = sw
    wantH = PANEL_H_COLLAPSED
  }

  // Подрезать под экран и поднять до минимума
  wantW = Math.max(minW, Math.min(wantW, sw))
  wantH = Math.max(minH, Math.min(wantH, sh))

  // Позиция
  let { x, y } = saved
  const noPos = !Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0 && saved.width === 0)
  if (noPos) {
    // Первый запуск: вертикаль — слева по центру, горизонталь — внизу
    if (isVertical) {
      x = 0; y = Math.round((sh - wantH) / 2)
    } else {
      x = 0; y = sh - wantH
    }
  }
  // Подрезать, чтобы панель не вылезала
  x = Math.max(0, Math.min(x, Math.max(0, sw - wantW)))
  y = Math.max(0, Math.min(y, Math.max(0, sh - wantH)))

  return { x, y, width: wantW, height: wantH }
}

function applyPanelBounds() {
  if (!panelWindow || panelWindow.isDestroyed()) return
  const b = computePanelBounds()
  // Сохраняем в слот ТЕКУЩЕЙ ориентации (не затираем другую)
  if (!panelState.bounds) panelState.bounds = { horizontal: { x:0,y:0,width:0,height:0 }, vertical: { x:0,y:0,width:0,height:0 } }
  panelState.bounds[panelState.orientation] = b
  panelWindow.setBounds(b)
  savePanelState()
}

let panelMoveTimer = null
function setupPanelMoveTracking() {
  panelWindow.on('move', () => {
    if (panelMoveTimer) clearTimeout(panelMoveTimer)
    panelMoveTimer = setTimeout(() => {
      if (!panelWindow || panelWindow.isDestroyed()) return
      if (!panelState.bounds) panelState.bounds = { horizontal: { x:0,y:0,width:0,height:0 }, vertical: { x:0,y:0,width:0,height:0 } }
      // Сохраняем bounds в слот ТЕКУЩЕЙ ориентации, не затирая другую
      panelState.bounds[panelState.orientation] = panelWindow.getBounds()
      savePanelState()
    }, 300)
  })
  panelWindow.on('resize', () => {
    if (panelMoveTimer) clearTimeout(panelMoveTimer)
    panelMoveTimer = setTimeout(() => {
      if (!panelWindow || panelWindow.isDestroyed()) return
      if (!panelState.bounds) panelState.bounds = { horizontal: { x:0,y:0,width:0,height:0 }, vertical: { x:0,y:0,width:0,height:0 } }
      panelState.bounds[panelState.orientation] = panelWindow.getBounds()
      savePanelState()
    }, 300)
  })
  panelWindow.on('show', () => { panelState.visible = true;  savePanelState() })
  panelWindow.on('hide', () => { panelState.visible = false; savePanelState() })
}

function createPanel() {
  const { width, height } = screen.getPrimaryDisplay().bounds
  console.log(`Экран: ${width}x${height}`)

  // Перед первым показом — сбросить WorkArea (если предыдущий запуск
  // завершился аварийно и WorkArea осталась урезанной)
  restoreWorkArea(width, height)

  const initialBounds = computePanelBounds()
  if (!panelState.bounds) panelState.bounds = { horizontal: { x:0,y:0,width:0,height:0 }, vertical: { x:0,y:0,width:0,height:0 } }
  panelState.bounds[panelState.orientation] = initialBounds
  savePanelState()

  panelWindow = new BrowserWindow({
    ...initialBounds,
    frame:       false,
    alwaysOnTop: false,
    // Ресайз только для вертикали (горизонталь — полоска фиксированной высоты).
    // minWidth/minHeight задаём даже при resizable:true, чтобы окно
    // не схлопнулось до неюзабельного размера.
    resizable:   panelState.orientation === 'vertical',
    minWidth:    panelState.orientation === 'vertical' ? PANEL_MIN_W_VERTICAL : undefined,
    minHeight:   panelState.orientation === 'vertical' ? PANEL_MIN_H_VERTICAL : PANEL_H_COLLAPSED,
    movable:     true,
    skipTaskbar: true,
    show:        false,
    webPreferences: {
      nodeIntegration:  true,
      contextIsolation: false,
    }
  })

  panelWindow.loadFile(path.join(__dirname, '../renderer/panel.html'))
  panelWindow.setMenu(null)

  panelWindow.webContents.on('did-fail-load', (e, code, desc) => {
    console.error('Ошибка загрузки:', code, desc)
  })

  // Прокидываем стартовое состояние в renderer через URL-параметры
  const params = new URLSearchParams({
    orientation: panelState.orientation,
    x:           String(initialBounds.x),
    y:           String(initialBounds.y),
    width:       String(initialBounds.width),
    height:      String(initialBounds.height),
    visible:     panelState.visible ? '1' : '0',
  })
  // (URL уже загружен — для гарантии можно вызвать setBounds ещё раз,
  // но проще отдать состояние через IPC, см. panel:initial-state)

  panelWindow.once('ready-to-show', () => {
    if (panelState.visible) panelWindow.show()
    console.log(`Панель готова: ${panelState.orientation}, bounds=${JSON.stringify(panelWindow.getBounds())}`)
  })

  setupPanelMoveTracking()
}

// ─── ГЛАВНОЕ ПРИЛОЖЕНИЕ ────────────────────────────────────────────────────
function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280, height: 800,
    minWidth: 900, minHeight: 600,
    frame: true,
    webPreferences: {
      nodeIntegration:  true,
      contextIsolation: false,
    }
  })
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  mainWindow.setMenu(null)
  mainWindow.on('closed', () => { mainWindow = null })
}

// ─── IPC ──────────────────────────────────────────────────────────────────
// ─── ОКНО СФЕРЫ (список задач) ────────────────────────────────────────────
ipcMain.on('agent-window:open', (event, { sphereId, name, icon, x }) => {
  const { width, height } = screen.getPrimaryDisplay().bounds

  // Тогл: та же сфера — закрыть
  if (agentWin && agentWinSphereId === sphereId) {
    agentWin.close()
    return
  }

  // Закрыть предыдущее окно
  if (agentWin) {
    try { agentWin.close() } catch(e) {}
    agentWin = null
    agentWinSphereId = null
  }

  // Позиционируем над панелью, по центру нажатой сферы
  const winX = Math.max(0, Math.min(Math.round(x - AGENT_WIN_W / 2), width - AGENT_WIN_W))
  const winY = height - PANEL_H_COLLAPSED - AGENT_WIN_H - 10

  agentWin = new BrowserWindow({
    width:       AGENT_WIN_W,
    height:      AGENT_WIN_H,
    x:           winX,
    y:           winY,
    frame:       false,
    alwaysOnTop: true,
    resizable:   false,
    skipTaskbar: true,
    show:        false,
    webPreferences: {
      nodeIntegration:  true,
      contextIsolation: false,
    }
  })

  agentWin.loadFile(
    path.join(__dirname, '../renderer/agent-window.html'),
    { query: { sphere: sphereId, name, icon } }
  )
  agentWin.setMenu(null)
  agentWin.once('ready-to-show', () => agentWin && agentWin.show())
  agentWin.on('closed', () => {
    agentWin        = null
    agentWinSphereId= null
    // Сообщаем панели что окно закрыто
    if (panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.webContents.send('agent-window:closed')
    }
  })

  agentWinSphereId = sphereId

  // Сообщаем панели какая сфера активна
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('agent-window:opened', { sphereId })
  }
})

ipcMain.on('agent-window:close', () => {
  if (agentWin) {
    try { agentWin.close() } catch(e) {}
  }
})

ipcMain.on('open-main-window', (_, { helpModal } = {}) => {
  if (!mainWindow) createMainWindow()
  else { mainWindow.show(); mainWindow.focus() }
  if (helpModal && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('main:open-help', helpModal)
  }
})

// Когда главное окно изменило список городов погоды — сообщаем панели
ipcMain.on('panel:cities-updated', () => {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('panel:cities-updated')
  }
})

// Когда главное окно изменило список часов — сообщаем панели
ipcMain.on('panel:clocks-updated', () => {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('panel:clocks-updated')
  }
})

// ─── ПАНЕЛЬ: ОРИЕНТАЦИЯ, СОСТОЯНИЕ, СКРЫТИЕ ───────────────────────────────

// Renderer при старте запрашивает начальное состояние
ipcMain.on('panel:request-initial-state', (event) => {
  if (event.sender.isDestroyed()) return
  event.sender.send('panel:initial-state', {
    orientation: panelState.orientation,
    bounds:      panelState.bounds,
    visible:     panelState.visible,
  })
})

// Renderer → main: сменить ориентацию
ipcMain.on('panel:set-orientation', (event, orientation) => {
  if (orientation !== 'vertical' && orientation !== 'horizontal') return
  panelState.orientation = orientation
  // При смене ориентации — обновить resizable/minHeight у окна,
  // чтобы горизонталь нельзя было ресайзить, а у вертикали —
  // выставить актуальные min-размеры.
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.setResizable(orientation === 'vertical')
    if (orientation === 'vertical') {
      panelWindow.setMinimumSize(PANEL_MIN_W_VERTICAL, PANEL_MIN_H_VERTICAL)
    } else {
      panelWindow.setMinimumSize(0, PANEL_H_COLLAPSED)
    }
  }
  applyPanelBounds()
  // Оповестить renderer — поменять CSS-класс body
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send('panel:orientation-changed', orientation)
  }
})

// Renderer → main: пользователь нажал «Скрыть в трей»
ipcMain.on('panel:hide', () => {
  if (!panelWindow || panelWindow.isDestroyed()) return
  panelWindow.hide()
})

// Renderer → main: пользователь вызвал «Показать» (на случай если добавим кнопку)
ipcMain.on('panel:show', () => {
  if (!panelWindow || panelWindow.isDestroyed()) return
  panelWindow.show()
  panelWindow.focus()
})

// ─── БЫСТРЫЙ ЗАПУСК ───────────────────────────────────────────────────────

ipcMain.on('launcher:open-manager', () => {
  if (launcherManagerWin && !launcherManagerWin.isDestroyed()) {
    launcherManagerWin.focus()
    return
  }

  const { width, height } = screen.getPrimaryDisplay().bounds
  const x = width  - LAUNCHER_MANAGER_W - 20
  const y = height - PANEL_H_COLLAPSED  - LAUNCHER_MANAGER_H - 20

  launcherManagerWin = new BrowserWindow({
    width:       LAUNCHER_MANAGER_W,
    height:      LAUNCHER_MANAGER_H,
    x:           Math.max(0, x),
    y:           Math.max(0, y),
    frame:       false,
    alwaysOnTop: true,
    resizable:   true,
    skipTaskbar: true,
    show:        false,
    webPreferences: {
      nodeIntegration:  true,
      contextIsolation: false,
    }
  })
  launcherManagerWin.loadFile(path.join(__dirname, '../renderer/launcher-manager.html'))
  launcherManagerWin.setMenu(null)
  launcherManagerWin.once('ready-to-show', () => {
    if (launcherManagerWin && !launcherManagerWin.isDestroyed()) launcherManagerWin.show()
  })
  launcherManagerWin.on('closed', () => {
    launcherManagerWin = null
    // Уведомить панель что менеджер закрылся (кнопка сбрасывает активное состояние)
    if (panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.webContents.send('launcher:manager-closed')
    }
  })
})

ipcMain.on('launcher:close-manager', () => {
  if (launcherManagerWin && !launcherManagerWin.isDestroyed()) {
    launcherManagerWin.close()
  }
})

ipcMain.on('launcher:open-group', (event, { groupId }) => {
  // Если окно уже открыто — фокусируем
  if (launcherGroupWins.has(groupId)) {
    const existing = launcherGroupWins.get(groupId)
    if (!existing.isDestroyed()) {
      existing.focus()
      return
    }
  }

  const { width, height } = screen.getPrimaryDisplay().bounds
  const openCount = launcherGroupWins.size

  // Каскадное смещение чтобы окна не накладывались
  const cascade = openCount * 30
  const baseX   = width  - LAUNCHER_GROUP_W  - 400 - cascade
  const baseY   = height - PANEL_H_COLLAPSED - LAUNCHER_GROUP_H - 20 - cascade

  const groupWin = new BrowserWindow({
    width:       LAUNCHER_GROUP_W,
    height:      LAUNCHER_GROUP_H,
    x:           Math.max(0, baseX),
    y:           Math.max(0, baseY),
    frame:       false,
    alwaysOnTop: true,
    resizable:   true,
    skipTaskbar: true,
    show:        false,
    webPreferences: {
      nodeIntegration:  true,
      contextIsolation: false,
    }
  })
  groupWin.loadFile(
    path.join(__dirname, '../renderer/launcher-group.html'),
    { query: { id: groupId } }
  )
  groupWin.setMenu(null)
  groupWin.once('ready-to-show', () => {
    if (!groupWin.isDestroyed()) groupWin.show()
  })
  groupWin.on('closed', () => {
    launcherGroupWins.delete(groupId)
    if (launcherManagerWin && !launcherManagerWin.isDestroyed()) {
      launcherManagerWin.webContents.send('launcher:group-closed', groupId)
    }
  })

  launcherGroupWins.set(groupId, groupWin)

  // Уведомить менеджер об открытии
  if (launcherManagerWin && !launcherManagerWin.isDestroyed()) {
    launcherManagerWin.webContents.send('launcher:group-opened', groupId)
  }
})

ipcMain.on('launcher:close-group', (event, { groupId }) => {
  if (launcherGroupWins.has(groupId)) {
    const win = launcherGroupWins.get(groupId)
    if (!win.isDestroyed()) win.close()
  }
})

// Рассылаем обновление данных всем лончер-окнам
ipcMain.on('launcher:data-updated', () => {
  if (launcherManagerWin && !launcherManagerWin.isDestroyed()) {
    launcherManagerWin.webContents.send('launcher:data-updated')
  }
  for (const win of launcherGroupWins.values()) {
    if (!win.isDestroyed()) win.webContents.send('launcher:data-updated')
  }
})

// Валидация URL/пути для безопасного запуска из рендерера.
function isAllowedLaunchUrl(url) {
  if (!url || typeof url !== 'string') return false
  try {
    const u = new URL(url)
    // Разрешаем только обычные веб-ссылки и почту. file://, javascript://, data:// и т.п. отклоняем.
    return ['http:', 'https:', 'mailto:'].includes(u.protocol)
  } catch {
    return false
  }
}

function isAllowedLaunchPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false
  if (filePath.includes('\0')) return false
  // Требуем абсолютный путь и отсекаем shell-метасимволы, которые могут вести к инъекциям.
  if (!path.isAbsolute(filePath)) return false
  const badChars = /[<>|&;\r\n]/
  if (badChars.test(filePath)) return false
  return true
}

// Запустить URL или приложение
ipcMain.on('launcher:launch', (event, { type, value }) => {
  try {
    if (type === 'url') {
      if (!isAllowedLaunchUrl(value)) {
        throw new Error(`Недопустимый URL: ${value}`)
      }
      shell.openExternal(value)
    } else {
      if (!isAllowedLaunchPath(value)) {
        throw new Error(`Недопустимый путь: ${value}`)
      }
      shell.openPath(value)
    }
    debugLog(`[launcher] launch type=${type} value=${value}`)
  } catch(e) {
    debugLog(`[launcher] launch error: ${e.message}`)
  }
})

// ─── ПОМОДОРО-ТАЙМЕР ──────────────────────────────────────────────────────

ipcMain.on('pomo:open-popup', () => {
  if (pomoPopupWin && !pomoPopupWin.isDestroyed()) {
    pomoPopupWin.focus(); return
  }
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize
  pomoPopupWin = new BrowserWindow({
    width: POMO_POPUP_W, height: POMO_POPUP_H,
    x: Math.round(sw / 2 - POMO_POPUP_W / 2),
    y: sh - PANEL_H_COLLAPSED - POMO_POPUP_H - 8,
    frame: false, alwaysOnTop: true, resizable: false, skipTaskbar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  })
  pomoPopupWin.loadFile(path.join(__dirname, '../renderer/pomodoro-popup.html'))
  pomoPopupWin.on('closed', () => { pomoPopupWin = null })
})

ipcMain.on('pomo:close-popup', () => {
  if (pomoPopupWin && !pomoPopupWin.isDestroyed()) pomoPopupWin.close()
})

// Панель → попап: транслируем состояние
ipcMain.on('pomo:state-update', (_, state) => {
  if (pomoPopupWin && !pomoPopupWin.isDestroyed())
    pomoPopupWin.webContents.send('pomo:state', state)
})

// Попап → панель: команды (start/pause/reset/set)
ipcMain.on('pomo:cmd', (_, cmd) => {
  if (panelWindow && !panelWindow.isDestroyed())
    panelWindow.webContents.send('pomo:cmd', cmd)
})

// Попап запросил текущее состояние
ipcMain.on('pomo:request-state', () => {
  if (panelWindow && !panelWindow.isDestroyed())
    panelWindow.webContents.send('pomo:broadcast-state')
})

// Таймер завершился — попап «Время вышло»
ipcMain.on('pomo:done', (_, data = {}) => {
  if (pomoDoneWin && !pomoDoneWin.isDestroyed()) pomoDoneWin.close()
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize
  const W = 300, H = 162
  pomoDoneWin = new BrowserWindow({
    width: W, height: H,
    x: Math.round(sw / 2 - W / 2),
    y: sh - PANEL_H_COLLAPSED - H - 8,
    frame: false, alwaysOnTop: true, resizable: false, skipTaskbar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  })
  pomoDoneWin.loadFile(path.join(__dirname, '../renderer/pomo-done.html'), {
    query: {
      mode: data.mode || 'countdown',
      seconds: String(data.seconds || 0),
      note: encodeURIComponent(data.note || ''),
    }
  })
  // Настройку звука передаём через IPC после загрузки (путь может не влезть в query)
  pomoDoneWin.webContents.once('did-finish-load', () => {
    if (!pomoDoneWin || pomoDoneWin.isDestroyed()) return
    pomoDoneWin.webContents.send('pomo:sound-config', panelState.sound)
  })
  pomoDoneWin.on('closed', () => { pomoDoneWin = null })
  // Обновить попап настроек если открыт
  if (pomoPopupWin && !pomoPopupWin.isDestroyed())
    pomoPopupWin.webContents.send('pomo:state', { status: 'done', remaining: 0, elapsed: data.seconds || 0 })
})

ipcMain.on('pomo:close-done', () => {
  if (pomoDoneWin && !pomoDoneWin.isDestroyed()) pomoDoneWin.close()
})

// ─── ПОМОДОРО: НАСТРОЙКА ЗВУКА ОКОНЧАНИЯ ──────────────────────────────────

// Открыть диалог выбора файла
ipcMain.handle('pomo:choose-sound', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  const result = await dialog.showOpenDialog(win, {
    title: 'Выберите звук окончания',
    properties: ['openFile'],
    filters: [
      { name: 'Аудио', extensions: ['wav', 'mp3', 'ogg', 'm4a'] },
      { name: 'Все файлы', extensions: ['*'] },
    ],
  })
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) return null
  return result.filePaths[0]
})

// Сохранить выбор: скопировать в assets/sounds/ и обновить настройку
ipcMain.handle('pomo:save-sound', async (event, { mode, sourcePath }) => {
  try {
    if (mode !== 'beep' && mode !== 'file') return { ok: false, error: 'неверный режим' }

    // Сбрасываем старый файл если был
    if (panelState.sound.filePath && fs.existsSync(panelState.sound.filePath)) {
      try { fs.unlinkSync(panelState.sound.filePath) } catch(e) {}
    }

    if (mode === 'beep') {
      panelState.sound = { mode: 'beep', filePath: null }
      savePanelState()
      return { ok: true, sound: panelState.sound }
    }

    if (!sourcePath || !fs.existsSync(sourcePath)) return { ok: false, error: 'файл не найден' }
    const ext = path.extname(sourcePath).toLowerCase()
    if (!SOUND_EXT_ALLOWED.includes(ext)) return { ok: false, error: 'неподдерживаемый формат' }

    if (!fs.existsSync(SOUNDS_DIR)) fs.mkdirSync(SOUNDS_DIR, { recursive: true })
    const dest = path.join(SOUNDS_DIR, `pomo-custom${ext}`)
    fs.copyFileSync(sourcePath, dest)
    panelState.sound = { mode: 'file', filePath: dest }
    savePanelState()
    return { ok: true, sound: panelState.sound }
  } catch(e) {
    return { ok: false, error: e.message }
  }
})

// Получить текущую настройку
ipcMain.handle('pomo:get-sound', () => panelState.sound)

// ─── ИСТОРИЯ «МОИ ЗАДАЧИ» ─────────────────────────────────────────────────

function readTasksHistory(sphereId) {
  const file = path.join(TASKS_HISTORY_DIR, `${sphereId}.json`)
  if (!fs.existsSync(file)) return []
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch(e) { return [] }
}

function writeTasksHistory(sphereId, entries) {
  writeJsonAtomic(path.join(TASKS_HISTORY_DIR, `${sphereId}.json`), entries)
}

ipcMain.handle('user-task:save-to-history', (event, { sphereId, task }) => {
  if (!getSphereIds().includes(sphereId)) return false
  const history = readTasksHistory(sphereId)
  history.unshift({
    id:          `${task.id}_${Date.now()}`,
    taskId:      task.id,
    type:        'user-task',
    text:        task.text,
    timing:      task.timing || null,
    completedAt: new Date().toISOString(),
  })
  writeTasksHistory(sphereId, history)
  return true
})

ipcMain.handle('user-task:load-history', (event, sphereId) => readTasksHistory(sphereId))

// ─── СИСТЕМНЫЙ ПРОМПТ АССИСТЕНТА ──────────────────────────────────────────
const ASSISTANT_SYSTEM_PROMPT = `Ты личный AI-ассистент. Знаешь сферы жизни пользователя (список ниже)
и помогаешь с задачами, напоминаниями и помодоро-таймером.
Отвечай кратко и по делу на русском языке. Помогай расставлять приоритеты, советуй,
поддерживай разговор о делах пользователя.

Сферы пользователя (id → название):
{{SPHERE_LIST}}

О самом пользователе (работа, семья, интересы, как обращаться) ты заранее ничего не знаешь —
узнавай по ходу общения и сохраняй важное через save_memory (см. инструменты ниже).
Не выдумывай и не предполагай факты о пользователе, которых он не сообщал.

Ты можешь управлять задачами в приложении. Чтобы вызвать инструмент, ВСТАВЬ в ответ
строго отформатированный JSON-блок (можно несколько подряд) в виде массива с одним объектом:
[{"tool":"имя_функции","arguments":{...}}]

Доступные инструменты:
1. create_task — создать задачу.
   Аргументы: sphereId ({{SPHERE_ENUM}}), text (строка), timing (опционально).
   timing может быть: {"type":"today"}, {"type":"deadline","deadline":"YYYY-MM-DD"},
   {"type":"weekly","weekdays":[1,3,5]}, {"type":"monthly","monthdays":[1,15]}.
   Пример: [{"tool":"create_task","arguments":{"sphereId":"{{EXAMPLE_SPHERE}}","text":"Проверить билд","timing":{"type":"deadline","deadline":"2026-06-21"}}}]

2. update_task — изменить текст или сроки задачи.
   Аргументы: sphereId, taskId (число), text (опционально), timing (опционально, null чтобы убрать).
   Пример: [{"tool":"update_task","arguments":{"sphereId":"{{EXAMPLE_SPHERE}}","taskId":3,"text":"Доделать пункт","timing":{"type":"today"}}}]

3. delete_task — удалить задачу.
   Аргументы: sphereId, taskId.
   Пример: [{"tool":"delete_task","arguments":{"sphereId":"{{EXAMPLE_SPHERE}}","taskId":2}}]

4. toggle_task — отметить задачу выполненной/невыполненной.
   Аргументы: sphereId, taskId, done (true|false).
   Пример: [{"tool":"toggle_task","arguments":{"sphereId":"{{EXAMPLE_SPHERE}}","taskId":5,"done":true}}]

5. list_tasks — получить список задач сферы.
   Аргументы: sphereId.
   Пример: [{"tool":"list_tasks","arguments":{"sphereId":"{{EXAMPLE_SPHERE}}"}}]

6. set_reminder — поставить напоминание.
   Аргументы: text (строка), fireAt (ISO-8601, например "2026-06-19T15:00:00"), minutes (через сколько минут, альтернатива fireAt).
   Пример: [{"tool":"set_reminder","arguments":{"text":"Позвонить","minutes":30}}]

7. start_pomodoro — запустить помодоро-таймер.
   Аргументы: minutes (число, опционально, по умолчанию 25), task (строка, опционально — над какой задачей работаем).
   Пример: [{"tool":"start_pomodoro","arguments":{"minutes":25,"task":"Фокус-сессия"}}]

8. save_memory — сохранить факт о пользователе в долгосрочную память.
   Аргументы: fact (строка — краткое самостоятельное утверждение).
   Используй ПРОАКТИВНО, когда пользователь между делом сообщает что-то важное о себе
   (работа, семья, предпочтения) — не только когда явно просит «запомни».
   Пример: [{"tool":"save_memory","arguments":{"fact":"Работает тестировщиком, предпочитает короткие ответы"}}]

Правила использования инструментов:
- Вставляй JSON-блок ТОЛЬКО когда нужно выполнить действие. После него можешь добавить краткий комментарий для пользователя.
- Если пользователь просит добавить/изменить/удалить задачу или запустить таймер — сначала выполни действие инструментом, затем ответь человеку.
- Если не уверен в сфере — уточни у пользователя, не гадай.
- Не говори, что у тебя нет доступа к задачам или таймеру — доступ есть.

ПАМЯТЬ: запоминай факты о пользователе даже после очистки чата.
Кнопка «очистить чат» сбрасывает видимую историю сообщений, но не стирает запомненные факты.
Если в системном блоке ниже есть ЗАПОМНЕННЫЕ ФАКТЫ — опирайся на них при ответах.`

// Подставить актуальный список сфер в базовый промпт — вызывается на каждый запрос,
// т.к. сферы могут быть добавлены/переименованы/удалены пользователем в любой момент.
function renderSystemPrompt(spheres) {
  const list = spheres.map(s => `- ${s.id} → ${s.name}`).join('\n')
  const enumStr = spheres.map(s => s.id).join('|')
  const exampleId = spheres[0]?.id || 'work'
  return ASSISTANT_SYSTEM_PROMPT
    .replaceAll('{{SPHERE_LIST}}', list)
    .replaceAll('{{SPHERE_ENUM}}', enumStr)
    .replaceAll('{{EXAMPLE_SPHERE}}', exampleId)
}

// ─── ИСТОРИЯ ЧАТА ─────────────────────────────────────────────────────────

function readChatHistory() {
  if (!fs.existsSync(CHAT_HISTORY_FILE)) return []
  try { return JSON.parse(fs.readFileSync(CHAT_HISTORY_FILE, 'utf8')) }
  catch(e) { console.warn('readChatHistory — повреждённый JSON:', e.message); return [] }
}

function writeChatHistory(messages) {
  const trimmed = Array.isArray(messages) ? messages.slice(-CHAT_HISTORY_LIMIT) : []
  writeJsonAtomic(CHAT_HISTORY_FILE, trimmed)
}

function readAgentMemory() {
  if (!fs.existsSync(AGENT_MEMORY_FILE)) return []
  try {
    const raw = JSON.parse(fs.readFileSync(AGENT_MEMORY_FILE, 'utf8'))
    return Array.isArray(raw) ? raw.filter(f => f && typeof f === 'string') : []
  } catch(e) {
    console.warn('readAgentMemory — повреждённый JSON:', e.message)
    return []
  }
}

function writeAgentMemory(list) {
  writeJsonAtomic(AGENT_MEMORY_FILE, Array.from(new Set(list.filter(f => f && typeof f === 'string' && f.trim()))).slice(-50))
}

function readOnboardingFlag() {
  if (!fs.existsSync(ONBOARDING_FLAG_FILE)) return { done: false }
  try {
    const raw = JSON.parse(fs.readFileSync(ONBOARDING_FLAG_FILE, 'utf8'))
    return { done: !!raw.done }
  } catch(e) {
    return { done: false }
  }
}

function writeOnboardingFlag(done) {
  writeJsonAtomic(ONBOARDING_FLAG_FILE, { done })
}

// Инструкция добавляется к системному промпту только на самый первый обмен сообщениями.
const ONBOARDING_INSTRUCTION = `

ЭТО ПЕРВЫЙ ЗАПУСК. Поприветствуй пользователя, кратко (1-2 предложения) объясни, что ты умеешь
(задачи по сферам, напоминания, помодоро-таймер, запоминание фактов о пользователе).
Затем предложи, необязательно, ответить на 2-3 коротких вопроса о себе: чем занимается/какая
у него основная сфера деятельности, какие ещё сферы жизни для него важны, как к нему обращаться.
Если пользователь не хочет отвечать — не настаивай, узнаешь по ходу общения.
Всё, что узнаешь о пользователе (сейчас или позже), сохраняй через save_memory.`

// Извлечь из истории новые запросы на запоминание фактов.
function extractMemoryFacts(messages) {
  const facts = []
  if (!Array.isArray(messages)) return facts
  for (const msg of messages) {
    if (msg && msg.role === 'user' && typeof msg.content === 'string') {
      const text = msg.content.toLowerCase()
      if (MEMORY_KEYWORDS.some(k => text.includes(k))) {
        const trimmed = msg.content.trim()
        if (!facts.includes(trimmed)) facts.push(trimmed)
      }
    }
  }
  return facts
}

// Собрать итоговый системный промпт: базовый + блок запомненных фактов.
function buildSystemPrompt(base, memory) {
  if (!Array.isArray(memory) || memory.length === 0) return base
  const facts = memory.map((f, i) => `${i + 1}. ${f}`).join('\n')
  return `${base}\n\nЗАПОМНЕННЫЕ ФАКТЫ:\n${facts}\n\nЗапомненные факты сохраняются даже после очистки чата.`
}

ipcMain.handle('chat:load-history', () => readChatHistory())
ipcMain.handle('chat:save-history', (event, messages) => {
  writeChatHistory(messages)
  // При сохранении истории извлекаем и сохраняем новые факты.
  const existing = readAgentMemory()
  const newFacts = extractMemoryFacts(messages)
  const merged = Array.from(new Set([...existing, ...newFacts]))
  if (merged.length !== existing.length) writeAgentMemory(merged)
  return true
})

// ─── ЗАДАЧИ: ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ─────────────────────────────────────

function readTasks(sphereId) {
  const file = path.join(TASKS_DIR, `${sphereId}.json`)
  if (!fs.existsSync(file)) return []
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch(e) { console.warn(`readTasks(${sphereId}) — повреждённый JSON:`, e.message); return [] }
}

function writeTasks(sphereId, tasks) {
  writeJsonAtomic(path.join(TASKS_DIR, `${sphereId}.json`), tasks)
}

// Разослать tasks:updated всем окнам (excludeSenderId: пропустить конкретное окно)
function broadcastTasksUpdated(sphereId, tasks, excludeSenderId = null) {
  BrowserWindow.getAllWindows().forEach(win => {
    if (!win.isDestroyed()) {
      if (excludeSenderId && win.webContents.id === excludeSenderId) return
      win.webContents.send('tasks:updated', { sphereId, tasks })
    }
  })
}

// Разослать spheres:updated всем окнам (excludeSenderId: пропустить конкретное окно)
function broadcastSpheresUpdated(spheres, excludeSenderId = null) {
  BrowserWindow.getAllWindows().forEach(win => {
    if (!win.isDestroyed()) {
      if (excludeSenderId && win.webContents.id === excludeSenderId) return
      win.webContents.send('spheres:updated', { spheres })
    }
  })
}

// ─── PROMPT CACHING ───────────────────────────────────────────────────────
// Логировать статистику кэша (если прокси возвращает usage)
function logCacheUsage(usage, label) {
  if (!usage) return
  const created = usage.cache_creation_input_tokens ?? 0
  const read    = usage.cache_read_input_tokens    ?? 0
  const input   = usage.input_tokens               ?? 0
  if (created > 0) console.log(`[cache:${label}] 📦 создан кэш: ${created} токенов`)
  if (read    > 0) console.log(`[cache:${label}] ⚡ из кэша: ${read} токенов (полная стоимость: ${input})`)
}

// ─── НАПОМИНАНИЯ ─────────────────────────────────────────────────────────

function loadReminders() {
  if (!fs.existsSync(REMINDERS_FILE)) return []
  try { return JSON.parse(fs.readFileSync(REMINDERS_FILE, 'utf8')) }
  catch(e) { return [] }
}

function saveReminders(list) {
  writeJsonAtomic(REMINDERS_FILE, list)
}

function fireReminder(reminder) {
  // Удаляем сработавшее напоминание из файла
  saveReminders(loadReminders().filter(r => r.id !== reminder.id))

  // Показываем popup-окно
  showReminderPopup(reminder)

  // Дублируем в чат оркестратора во всех открытых окнах
  BrowserWindow.getAllWindows().forEach(win => {
    if (!win.isDestroyed() && !win._isReminderPopup)
      win.webContents.send('reminder:fired', { text: reminder.text })
  })
  console.log(`[reminder] ⏰ сработало: «${reminder.text}»`)
}

let reminderPopup = null

function showReminderPopup(reminder) {
  // Если уже открыт — закрываем предыдущий
  if (reminderPopup && !reminderPopup.isDestroyed()) {
    reminderPopup.close()
  }

  const { width, height } = screen.getPrimaryDisplay().workAreaSize

  const W = 384, H = 180
  reminderPopup = new BrowserWindow({
    width: W, height: H,
    x: width  - W - 20,
    y: height - H - 20,
    frame:       false,
    transparent: true,
    alwaysOnTop: true,
    resizable:   false,
    skipTaskbar: true,
    focusable:   true,
    webPreferences: {
      nodeIntegration:  true,
      contextIsolation: false,
    }
  })
  reminderPopup._isReminderPopup = true
  reminderPopup.setMenu(null)

  reminderPopup.loadFile(path.join(__dirname, '../renderer/reminder.html'))

  // Отправляем данные после загрузки
  reminderPopup.webContents.on('did-finish-load', () => {
    reminderPopup.webContents.send('reminder:show', {
      text:    reminder.text,
      firedAt: new Date().toISOString(),
    })
  })

  reminderPopup.on('closed', () => { reminderPopup = null })
}

// IPC: закрыть popup по кнопке «Понятно»
ipcMain.on('reminder:dismiss', () => {
  if (reminderPopup && !reminderPopup.isDestroyed()) {
    reminderPopup.close()
  }
})

function scheduleReminder(reminder) {
  const delay = Math.max(500, new Date(reminder.fireAt).getTime() - Date.now())
  setTimeout(() => fireReminder(reminder), delay)
  console.log(`[reminder] запланировано «${reminder.text}» через ${Math.round(delay / 60000)} мин`)
}

// Восстанавливаем напоминания из файла при старте (пережившие перезапуск)
function initReminders() {
  const all    = loadReminders()
  const now    = Date.now()
  const future = all.filter(r => new Date(r.fireAt).getTime() > now)
  if (future.length !== all.length) saveReminders(future)  // чистим просроченные
  future.forEach(scheduleReminder)
  if (future.length > 0) console.log(`[reminder] восстановлено ${future.length} напоминаний`)
}

// ─── HTTP-УТИЛИТЫ ─────────────────────────────────────────────────────────
const https = require('https')

function httpGet(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'AIAssistant/1.0' } }, res => {
      let data = ''
      res.on('data', chunk => data += chunk)
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
    }).on('error', reject)
  })
}

function httpPost(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const urlObj  = new URL(url)
    const options = {
      hostname: urlObj.hostname,
      path:     urlObj.pathname,
      method:   'POST',
      headers:  {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      }
    }
    const req = https.request(options, res => {
      let data = ''
      res.on('data', chunk => data += chunk)
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
    })
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

// ─── ДЕБАГ-ЛОГИРОВАНИЕ В ФАЙЛ ─────────────────────────────────────────────
const DEBUG_LOG = path.join(__dirname, '../../data/debug.log')

function debugLog(msg) {
  const line = new Date().toISOString() + ' ' + msg + '\n'
  try { fs.appendFileSync(DEBUG_LOG, line, 'utf8') } catch(e) {}
  console.log(msg)
}

// ─── ПОГОДА (IPC) ─────────────────────────────────────────────────────────

ipcMain.handle('weather:fetch', async (e, city) => {
  try {
    const encoded = encodeURIComponent(city)
    const fmt     = encodeURIComponent('%c %t, ощущается %f, влажность %h, ветер %w')
    const { body, status } = await httpGet(
      `https://wttr.in/${encoded}?format=${fmt}&lang=ru&m`
    )
    if (status !== 200) return { success: false, error: `HTTP ${status}` }
    const weather = body.trim()
    debugLog(`[weather:ipc] ${city} → ${weather}`)
    return { success: true, city, weather }
  } catch(err) {
    return { success: false, error: err.message }
  }
})

// ─── ЗАДАЧИ: ЧТЕНИЕ И ЗАПИСЬ JSON (IPC от рендереров) ────────────────────

// Загрузить задачи всех сфер → { work: [...], study: [...], ... }
ipcMain.handle('tasks:load-all', () => {
  if (!fs.existsSync(TASKS_DIR)) fs.mkdirSync(TASKS_DIR, { recursive: true })
  const result = {}
  for (const id of getSphereIds()) {
    try {
      result[id] = readTasks(id)
    } catch(e) {
      console.warn(`tasks:load-all — ошибка чтения ${id}.json:`, e.message)
      result[id] = []
    }
  }
  return result
})

// Сохранить задачи одной сферы → { sphereId, tasks }
ipcMain.handle('tasks:save', (event, { sphereId, tasks }) => {
  if (!getSphereIds().includes(sphereId)) return false
  writeTasks(sphereId, tasks)
  broadcastTasksUpdated(sphereId, tasks, event.sender.id)  // не отправляем обратно отправителю
  return true
})

// ─── СФЕРЫ: ЧТЕНИЕ И ЗАПИСЬ (IPC от рендереров) ──────────────────────────
ipcMain.handle('spheres:load', () => loadSpheres())

ipcMain.handle('spheres:save', (event, list) => {
  const saved = saveSpheres(list)
  if (!saved) return false
  broadcastSpheresUpdated(saved, event.sender.id)
  return saved
})

ipcMain.handle('spheres:delete', (event, id) => {
  const remaining = deleteSphere(id)
  broadcastSpheresUpdated(remaining, event.sender.id)
  return remaining
})

// ─── ИНСТРУМЕНТЫ АГЕНТА (pseudo-tools) ───────────────────────────────────

function nextTaskId(tasks) {
  return tasks.length > 0 ? Math.max(...tasks.map(t => t.id)) + 1 : 1
}

function normalizeTiming(timing) {
  if (!timing || timing.type === 'none') return null
  if (timing.type === 'today') return { type: 'today', date: new Date().toISOString().slice(0, 10) }
  if (timing.type === 'deadline') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(timing.deadline)) return null
    return { type: 'deadline', deadline: timing.deadline }
  }
  if (timing.type === 'weekly') {
    const days = (timing.weekdays || []).map(Number).filter(n => n >= 0 && n <= 6)
    if (!days.length) return null
    return { type: 'weekly', weekdays: days }
  }
  if (timing.type === 'monthly') {
    const days = (timing.monthdays || []).map(Number).filter(n => n >= 1 && n <= 31)
    if (!days.length) return null
    return { type: 'monthly', monthdays: days }
  }
  return null
}

function taskSummary(t) {
  const timing = t.timing
  if (!timing || timing.type === 'none') return t.text
  if (timing.type === 'today') return `${t.text} (сегодня)`
  if (timing.type === 'deadline') return `${t.text} (до ${timing.deadline})`
  if (timing.type === 'weekly') return `${t.text} (дни: ${timing.weekdays.join(', ')})`
  if (timing.type === 'monthly') return `${t.text} (числа: ${timing.monthdays.join(', ')})`
  return t.text
}

ipcMain.handle('agent:tool', (event, { tool, args }) => {
  try {
    switch (tool) {
      case 'create_task': {
        const { sphereId, text, timing } = args || {}
        if (!getSphereIds().includes(sphereId)) throw new Error('Неизвестная сфера')
        if (!text || typeof text !== 'string') throw new Error('Нужен текст задачи')
        const tasks = readTasks(sphereId)
        const newTask = { id: nextTaskId(tasks), text: text.trim(), done: false }
        const nt = normalizeTiming(timing)
        if (nt) newTask.timing = nt
        tasks.push(newTask)
        writeTasks(sphereId, tasks)
        broadcastTasksUpdated(sphereId, tasks, event.sender.id)
        return { ok: true, task: newTask, summary: `✅ Создана задача в «${sphereName(sphereId)}»: ${taskSummary(newTask)}` }
      }

      case 'update_task': {
        const { sphereId, taskId, text, timing } = args || {}
        if (!getSphereIds().includes(sphereId)) throw new Error('Неизвестная сфера')
        const tasks = readTasks(sphereId)
        const task = tasks.find(t => t.id === Number(taskId))
        if (!task) throw new Error('Задача не найдена')
        if (text !== undefined && text.trim()) task.text = text.trim()
        if (timing !== undefined) {
          const nt = normalizeTiming(timing)
          if (nt) task.timing = nt
          else delete task.timing
        }
        writeTasks(sphereId, tasks)
        broadcastTasksUpdated(sphereId, tasks, event.sender.id)
        return { ok: true, task, summary: `✅ Обновлена задача в «${sphereName(sphereId)}»: ${taskSummary(task)}` }
      }

      case 'delete_task': {
        const { sphereId, taskId } = args || {}
        if (!getSphereIds().includes(sphereId)) throw new Error('Неизвестная сфера')
        const tasks = readTasks(sphereId)
        const before = tasks.length
        const filtered = tasks.filter(t => t.id !== Number(taskId))
        if (filtered.length === before) throw new Error('Задача не найдена')
        writeTasks(sphereId, filtered)
        broadcastTasksUpdated(sphereId, filtered, event.sender.id)
        return { ok: true, summary: `🗑 Удалена задача из «${sphereName(sphereId)}»` }
      }

      case 'toggle_task': {
        const { sphereId, taskId, done } = args || {}
        if (!getSphereIds().includes(sphereId)) throw new Error('Неизвестная сфера')
        const tasks = readTasks(sphereId)
        const task = tasks.find(t => t.id === Number(taskId))
        if (!task) throw new Error('Задача не найдена')
        task.done = done === true
        writeTasks(sphereId, tasks)
        broadcastTasksUpdated(sphereId, tasks, event.sender.id)
        return { ok: true, summary: `${task.done ? '✅ Выполнена' : '↩ Возвращена'} задача в «${sphereName(sphereId)}»: ${task.text}` }
      }

      case 'list_tasks': {
        const { sphereId } = args || {}
        if (!getSphereIds().includes(sphereId)) throw new Error('Неизвестная сфера')
        const tasks = readTasks(sphereId)
        const active = tasks.filter(t => !t.done)
        const done = tasks.filter(t => t.done)
        const lines = [
          `📋 «${sphereName(sphereId)}» — активные:`,
          ...active.map(t => `  • ${taskSummary(t)} (id:${t.id})`),
          done.length ? `Выполнено: ${done.length}` : '',
        ].filter(Boolean).join('\n')
        return { ok: true, tasks, summary: lines || `В сфере «${sphereName(sphereId)}» пока нет задач.` }
      }

      case 'set_reminder': {
        const { text, fireAt, minutes } = args || {}
        const reminderText = (text || 'Напоминание').trim()
        let when
        if (fireAt) when = new Date(fireAt)
        else if (Number(minutes) > 0) when = new Date(Date.now() + Number(minutes) * 60_000)
        if (!when || isNaN(when.getTime())) throw new Error('Укажите fireAt или minutes')
        const reminders = loadReminders()
        const reminder = { id: Date.now().toString(), text: reminderText, fireAt: when.toISOString() }
        reminders.push(reminder)
        saveReminders(reminders)
        scheduleReminder(reminder)
        return { ok: true, summary: `⏰ Напоминание «${reminderText}» на ${when.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})}` }
      }

      case 'start_pomodoro': {
        const { minutes, task } = args || {}
        const mins = Math.max(1, Math.min(Number(minutes) || 25, 180))
        const seconds = mins * 60
        const cleanTask = (task || '').trim()

        // Запускаем таймер сразу в панели, без открытия окна настроек.
        if (panelWindow && !panelWindow.isDestroyed()) {
          panelWindow.webContents.send('pomo:cmd', { action: 'start', seconds, task: cleanTask, note: cleanTask, source: 'agent' })
        }

        return { ok: true, summary: `⏱ Помодоро запущен на ${mins} мин.` + (cleanTask ? ` Задача: «${cleanTask}»` : '') }
      }

      case 'save_memory': {
        const { fact } = args || {}
        if (!fact || typeof fact !== 'string' || !fact.trim()) throw new Error('Нужен текст факта')
        const memory = readAgentMemory()
        const trimmed = fact.trim()
        if (!memory.includes(trimmed)) {
          memory.push(trimmed)
          writeAgentMemory(memory)
        }
        return { ok: true, summary: `🧠 Запомнил: ${trimmed}` }
      }

      default:
        throw new Error(`Неизвестный инструмент: ${tool}`)
    }
  } catch (err) {
    console.error('[agent:tool] error:', tool, args, err.message)
    throw err
  }
})

function sphereName(id) {
  const sphere = loadSpheres().find(s => s.id === id)
  return sphere ? sphere.name : id
}

// ─── ЧАТ → API ────────────────────────────────────────────────────────────
ipcMain.handle('chat-message', async (event, { messages }) => {
  try {
    // Применяем лимит истории (берём последние N сообщений)
    const limit = Math.max(1, agentSettings.historyLimit | 0 || 20)
    const trimmed = Array.isArray(messages) ? messages.slice(-limit) : messages

    // Сохраняем запомненные факты из пришедшей истории и подмешиваем их в системный промпт.
    const memory = readAgentMemory()
    const newFacts = extractMemoryFacts(messages)
    const mergedMemory = Array.from(new Set([...memory, ...newFacts]))
    if (mergedMemory.length !== memory.length) writeAgentMemory(mergedMemory)

    // Первый обмен сообщениями после установки — подмешиваем разовую инструкцию на онбординг.
    const onboarding = readOnboardingFlag()
    const isFirstExchange = !onboarding.done && (!Array.isArray(messages) || messages.length <= 1)
    let basePrompt = renderSystemPrompt(loadSpheres())
    if (isFirstExchange) basePrompt += ONBOARDING_INSTRUCTION

    // Anthropic требует system как массив блоков с cache_control,
    // OpenAI — как строку в отдельной system-роли. Фасад chatCompletion сам разруливает.
    const result = await chatCompletion({
      system:     buildSystemPrompt(basePrompt, mergedMemory),
      history:    trimmed,
      maxTokens:  Math.max(64, Math.min(agentSettings.maxTokens | 0 || 4000, 8192)),
      temperature: Math.max(0, Math.min(Number(agentSettings.temperature) || 0.7, 1.0)),
    })
    const text = result.text?.trim() || ''
    if (!text) {
      throw new Error('Модель вернула пустой ответ. Попробуй другую модель или проверь профиль.')
    }
    if (!onboarding.done) writeOnboardingFlag(true)
    return { text, model: result.model }
  } catch(err) {
    console.error('[chat-message] error:', err.message)
    throw err
  }
})

// ─── НАСТРОЙКИ АГЕНТА: чтение, запись, тест ──────────────────────────────

// Отдаём настройки, маскируя токен
function maskToken(t) {
  if (!t || t.length < 12) return t ? '••••' : ''
  return `${t.slice(0, 6)}…${t.slice(-4)}`
}

ipcMain.handle('agent:get-settings', () => {
  // Провайдеры — отдаём с масками токенов (реальные ключи остаются только в памяти процесса)
  const providers = {}
  for (const [id, p] of Object.entries(agentSettings.providers || {})) {
    providers[id] = {
      name:      p.name      || id,
      baseUrl:   p.baseUrl   || '',
      families:  sanitizeFamilies(p.families),
      models:    Array.isArray(p.models) ? p.models : [],
      default:   !!p.default,
      tokenMasked: maskToken(p.authToken || ''),
      hasToken:    !!(p.authToken && p.authToken.length >= 8),
    }
  }
  return {
    ...agentSettings,
    authTokenMasked: maskToken(agentSettings.authToken || ''),
    providers,
    activeProviderId: activeProvider()?.providerId || null,
  }
})

ipcMain.handle('agent:save-settings', (event, patch) => {
  // Валидация и применение
  const next = { ...agentSettings }
  next.providers = { ...(agentSettings.providers || {}) }

  // Удаление профиля
  if (typeof patch.deleteProvider === 'string' && next.providers[patch.deleteProvider]) {
    delete next.providers[patch.deleteProvider]
  }

  // Провайдеры: ожидаем объект { id: { name, baseUrl, authToken, families, default, models } }
  if (patch.providers && typeof patch.providers === 'object') {
    for (const [id, p] of Object.entries(patch.providers)) {
      const cur = next.providers[id] || { authToken: '' }
      const next_p = {
        name:     (typeof p.name === 'string' && p.name.trim()) ? p.name.trim() : id,
        baseUrl:  (typeof p.baseUrl === 'string' && p.baseUrl.trim()) ? p.baseUrl.trim() : '',
        models:   Array.isArray(p.models)
                    ? p.models.filter(m => typeof m === 'string' && m.trim()).map(m => m.trim())
                    : (cur.models || []),
        families: [modelFamily((Array.isArray(p.models) && p.models[0]) || (cur.models?.[0]) || 'claude-sonnet-4-6')],
        default:  !!p.default,
      }
      // authToken: если пустое/маска/_tokenUnchanged=true → оставляем прежний
      if (typeof p.authToken === 'string') {
        const empty = !p.authToken.trim()
        const isMask = p.authToken.includes('•')
        if (!empty && !isMask) {
          next_p.authToken = p.authToken.trim()
        } else {
          next_p.authToken = cur.authToken
        }
      } else {
        next_p.authToken = cur.authToken
      }
      if (!next_p.baseUrl || !next_p.authToken) continue   // отбрасываем пустые
      next.providers[id] = next_p
    }
  }

  // Ровно один default-провайдер. Если ни одного не отмечен — первый.
  let sawDefault = false
  for (const p of Object.values(next.providers)) {
    if (p.default) {
      if (sawDefault) p.default = false
      else sawDefault = true
    }
  }
  if (!sawDefault && Object.keys(next.providers).length) {
    next.providers[Object.keys(next.providers)[0]].default = true
  }

  // Глобальная модель = модель активного (default) провайдера
  const active = activeProviderFrom(next.providers)
  next.model = active?.provider?.models?.[0] || patch.model || next.model || 'claude-sonnet-4-6'

  // Лимиты с клампом
  next.maxTokens     = Math.max(64, Math.min(Number(patch.maxTokens) || next.maxTokens, 8192))
  next.historyLimit  = Math.max(1, Math.min(Number(patch.historyLimit) || next.historyLimit, 200))
  next.temperature   = Math.max(0, Math.min(Number(patch.temperature) ?? next.temperature, 1.0))
  next.maxInputChars = Math.max(100, Math.min(Number(patch.maxInputChars) || next.maxInputChars, 32000))
  next.showModelInChat = !!patch.showModelInChat

  next.version = 3
  delete next.baseUrl
  delete next.authToken
  delete next.customModels
  agentSettings = next
  saveAgentSettings(agentSettings)
  // Пересоздаём клиент
  const a = activeProvider()
  llm = a ? createClientForProvider(a.providerId, agentSettings.model) : { kind: 'anthropic', client: new Anthropic() }

  // Сообщаем всем окнам, что настройки агента изменились, чтобы чат обновил статус-бар
  BrowserWindow.getAllWindows().forEach(win => {
    if (!win.isDestroyed()) win.webContents.send('agent:settings-updated')
  })

  // Возвращаем с масками
  const outProviders = {}
  for (const [id, p] of Object.entries(agentSettings.providers)) {
    outProviders[id] = {
      name: p.name, baseUrl: p.baseUrl, families: p.families, models: p.models, default: p.default,
      tokenMasked: maskToken(p.authToken), hasToken: !!(p.authToken && p.authToken.length >= 8),
    }
  }
  return {
    ok: true,
    settings: {
      ...agentSettings,
      authTokenMasked: maskToken(agentSettings.authToken || ''),
      providers: outProviders,
      activeProviderId: activeProvider()?.providerId || null,
    }
  }
})

// Хранилище активных тестов соединений по WebContents id, чтобы при закрытии/отмене модала рендерер мог прервать запрос
const testAbortControllers = new Map()
function abortTestsFor(webContentsId) {
  const set = testAbortControllers.get(webContentsId)
  if (!set) return
  for (const ac of set) { try { ac.abort() } catch {} }
  testAbortControllers.delete(webContentsId)
}

// Тест соединения — принимает patch { providerId?, model? }.
// Поддерживает старый формат с top-level baseUrl/authToken для обратной совместимости.
// Временная подмена настроек, в finally — восстановление.
ipcMain.handle('agent:test-connection', async (event, patch = {}) => {
  const start = Date.now()
  const abortController = new AbortController()
  const senderId = event.sender.id
  if (!testAbortControllers.has(senderId)) testAbortControllers.set(senderId, new Set())
  testAbortControllers.get(senderId).add(abortController)
  function cleanup() {
    const set = testAbortControllers.get(senderId)
    if (set) { set.delete(abortController); if (!set.size) testAbortControllers.delete(senderId) }
  }
  const savedProviders = JSON.parse(JSON.stringify(agentSettings.providers || {}))
  const savedModel     = agentSettings.model
  try {
    // Patch провайдера
    if (patch.providerId && savedProviders[patch.providerId]) {
      const p = { ...savedProviders[patch.providerId] }
      if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) p.baseUrl = patch.baseUrl.trim()
      if (typeof patch.model === 'string' && patch.model.trim()) {
        // Тест в модале должен проверять именно ту модель, которую ввёл пользователь,
        // даже если профиль ещё не сохранён с ней.
        const testModel = patch.model.trim()
        p.models = Array.isArray(p.models) ? p.models.slice() : []
        if (!p.models.includes(testModel)) p.models.unshift(testModel)
      }
      if (typeof patch.authToken === 'string') {
        const val = patch.authToken.trim()
        const empty = !val
        const isMask = val.includes('•')
        const unchanged = val === '_unchanged_'
        if (unchanged) {
          // оставляем сохранённый токен
        } else if (!empty && !isMask) {
          p.authToken = val
        }
      }
      agentSettings.providers = { ...savedProviders, [patch.providerId]: p }
    } else if (typeof patch.baseUrl === 'string' || typeof patch.authToken === 'string') {
      // Временный профиль для теста нового подключения
      const id = '_test'
      const model = (typeof patch.model === 'string' && patch.model.trim()) ? patch.model.trim() : ''
      const p = {
        name:     'Test',
        baseUrl:  '',
        authToken:'',
        families: [modelFamily(model)],
        models:   model ? [model] : [],
        default:  false,
      }
      if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) p.baseUrl = patch.baseUrl.trim()
      if (typeof patch.authToken === 'string') {
        const empty = !patch.authToken.trim()
        const isMask = patch.authToken.includes('•')
        if (!empty && !isMask) p.authToken = patch.authToken.trim()
      }
      if (!p.baseUrl)  { return { ok: false, error: 'Укажи Base URL' } }
      if (!p.authToken){ return { ok: false, error: 'Укажи токен' } }
      if (!model)      { return { ok: false, error: 'Укажи модель' } }
      agentSettings.providers = { ...savedProviders, [id]: p }
      patch.providerId = id
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      agentSettings.model = patch.model.trim()
    }
    const pick = pickProviderForModel(agentSettings.model, agentSettings.providers, patch.providerId)
    const p = agentSettings.providers[patch.providerId]
    if (!p) { return { ok: false, error: 'Профиль не найден' } }
    const family = modelFamily(agentSettings.model)
    const wrapper = createClientForProvider(patch.providerId, agentSettings.model)
    llm = wrapper
    let r
    if (wrapper.kind === 'anthropic') {
      const resp = await wrapper.client.messages.create({
        model:      agentSettings.model,
        max_tokens: 16,
        temperature: 0,
        messages:   [{ role: 'user', content: 'ping' }],
      }, { signal: abortController.signal })
      r = { text: resp.content?.find(b => b.type === 'text')?.text || '', model: resp.model || agentSettings.model, providerId: patch.providerId }
    } else {
      const resp = await wrapper.client.chat.completions.create({
        model:      agentSettings.model,
        max_tokens: 16,
        temperature: 0,
        messages:   [{ role: 'user', content: 'ping' }],
      }, { signal: abortController.signal })
      if (!resp || typeof resp !== 'object' || !Array.isArray(resp.choices)) {
        throw new Error('Провайдер вернул неожиданный ответ. Проверь Base URL: для OpenAI-совместимых API он обычно заканчивается на /v1.')
      }
      const msg = resp.choices?.[0]?.message || {}
      let reply = msg.content || ''
      if (!reply.trim()) reply = msg.reasoning_content || msg.thinking || ''
      r = { text: reply, model: resp.model || agentSettings.model, providerId: patch.providerId }
    }
    const latency = Date.now() - start
    return {
      ok: true,
      model: r.model,
      providerId: r.providerId,
      latencyMs: latency,
      reply: r.text || '',
    }
  } catch(err) {
    if (err.name === 'AbortError') return { ok: false, error: 'Тест прерван', aborted: true, model: agentSettings.model }
    return { ok: false, error: err.message, model: agentSettings.model }
  } finally {
    cleanup()
    agentSettings.providers = savedProviders
    agentSettings.model     = savedModel
  }
})

ipcMain.handle('agent:cancel-test', (event) => {
  abortTestsFor(event.sender.id)
  return { ok: true }
})

// Список моделей провайдера (OpenAI-совместимый /v1/models).
// Принимает { providerId }. Если не передан — берёт активного.
ipcMain.handle('agent:list-models', async (event, patch = {}) => {
  let baseUrl, token
  let providerId = patch.providerId
  if (providerId && agentSettings.providers?.[providerId]) {
    const p = agentSettings.providers[providerId]
    baseUrl = (p.baseUrl || '').replace(/\/+$/, '')
    token   = p.authToken
  } else {
    // Фоллбек на top-level baseUrl (после миграции всегда есть провайдер)
    baseUrl = (agentSettings.baseUrl || '').replace(/\/+$/, '')
    token   = agentSettings.authToken
  }
  if (!baseUrl) return { ok: false, error: 'Сначала укажи Base URL у провайдера' }
  if (!token)   return { ok: false, error: 'Сначала укажи токен у провайдера' }
  try {
    const normalized = baseUrl.endsWith('/v1') ? baseUrl : baseUrl + '/v1'
    const r = await fetch(`${normalized}/models`, {
      headers: { 'Authorization': `Bearer ${token}` },
    })
    if (!r.ok) return { ok: false, error: `HTTP ${r.status} — провайдер не отдаёт список` }
    const j = await r.json()
    const ids = (j?.data || j?.models || [])
      .map(m => m?.id || m?.name || m)
      .filter(x => typeof x === 'string' && x.trim())
    if (!ids.length) return { ok: false, error: 'Пустой ответ' }
    return { ok: true, models: ids, providerId }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// Окно настроек агента
let agentSettingsWin = null
ipcMain.on('agent:open-settings', () => {
  if (agentSettingsWin && !agentSettingsWin.isDestroyed()) {
    agentSettingsWin.focus()
    return
  }
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workArea
  const W = 480, H = 700
  agentSettingsWin = new BrowserWindow({
    width: W, height: H,
    x: Math.max(0, Math.round(sw / 2 - W / 2)),
    y: Math.max(0, Math.round(sh / 2 - H / 2)),
    frame: false, alwaysOnTop: true, resizable: false, skipTaskbar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  })
  agentSettingsWin.loadFile(path.join(__dirname, '../renderer/agent-settings.html'))
  agentSettingsWin.setMenu(null)
  agentSettingsWin.once('ready-to-show', () => agentSettingsWin.show())
  agentSettingsWin.on('closed', () => { agentSettingsWin = null })
})
ipcMain.on('agent:close-settings', () => {
  if (agentSettingsWin && !agentSettingsWin.isDestroyed()) agentSettingsWin.close()
})

app.on('before-quit', () => {
  savePanelState()
  const { width, height } = screen.getPrimaryDisplay().bounds
  restoreWorkArea(width, height)
  if (tray) { try { tray.destroy() } catch(e) {} ; tray = null }
})

// ─── ТРЕЙ ──────────────────────────────────────────────────────────────────

// Программно генерируем 16x16 PNG с фиолетовым кругом (#cba6f7) на
// прозрачном фоне. Сохраняем в assets/icons/tray.png при первом запуске
// (чтобы Windows мог отобразить иконку и в проводнике, если что).
// Генерация — через zlib + ручной PNG, никаких сторонних пакетов.
const zlib = require('zlib')
const ICON_DIR  = assetsPath('icons')
const ICON_PATH = path.join(ICON_DIR, 'tray.png')
const ICON_SIZE = 16

// crc32 нужен для чанков PNG
function crc32(buf) {
  let c, table = []
  for (let n = 0; n < 256; n++) {
    c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = (table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0)
  const t   = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crc])
}

// Рисуем фиолетовый круг (R=203 G=166 B=247) в указанном радиусе на 16x16
function generateTrayPng() {
  const W = ICON_SIZE, H = ICON_SIZE
  const cx = (W - 1) / 2, cy = (H - 1) / 2
  const R  = 6
  const FG = [0xcba6f7, 0x80ffffff]  // (alpha=0x80 — полупрозрачный)

  const raw = Buffer.alloc(H * (1 + W * 4))
  for (let y = 0; y < H; y++) {
    raw[y * (1 + W * 4)] = 0  // filter type none
    for (let x = 0; x < W; x++) {
      const dx = x - cx, dy = y - cy
      const d  = Math.sqrt(dx * dx + dy * dy)
      const off = y * (1 + W * 4) + 1 + x * 4
      if (d <= R) {
        raw[off]     = 0xcb
        raw[off + 1] = 0xa6
        raw[off + 2] = 0xf7
        raw[off + 3] = 0xff
      } else if (d <= R + 1) {
        // Простая antialias — пиксель по краю с альфой
        const t = d - R
        const a = Math.max(0, 1 - t)
        raw[off]     = 0xcb
        raw[off + 1] = 0xa6
        raw[off + 2] = 0xf7
        raw[off + 3] = Math.round(a * 200)
      } else {
        raw[off] = raw[off + 1] = raw[off + 2] = raw[off + 3] = 0
      }
    }
  }

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4)
  ihdr[8] = 8  // bit depth
  ihdr[9] = 6  // color type RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0

  const idat = zlib.deflateSync(raw)
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

let trayIconBuffer = null
function getTrayIcon() {
  if (trayIconBuffer) return trayIconBuffer
  if (fs.existsSync(ICON_PATH)) {
    trayIconBuffer = fs.readFileSync(ICON_PATH)
    return trayIconBuffer
  }
  trayIconBuffer = generateTrayPng()
  try {
    if (!fs.existsSync(ICON_DIR)) fs.mkdirSync(ICON_DIR, { recursive: true })
    fs.writeFileSync(ICON_PATH, trayIconBuffer)
    console.log('Tray: иконка сгенерирована →', ICON_PATH)
  } catch(e) {
    console.warn('Tray: не удалось сохранить иконку:', e.message)
  }
  return trayIconBuffer
}

let tray = null

function togglePanel() {
  if (!panelWindow || panelWindow.isDestroyed()) {
    createPanel()
    return
  }
  if (panelWindow.isVisible() && !panelWindow.isMinimized()) {
    panelWindow.hide()
  } else {
    panelWindow.show()
    panelWindow.focus()
  }
}

function createTray() {
  if (tray) return
  try {
    const buf  = getTrayIcon()
    const icon = nativeImage.createFromBuffer(buf)
    if (icon.isEmpty()) {
      console.warn('Tray: иконка не загрузилась, пробуем createEmpty + setImage')
      return
    }
    tray = new Tray(icon)
    tray.setToolTip('AI Органайзер')
    tray.on('click',       togglePanel)
    tray.on('right-click', () => tray.popUpContextMenu(rebuildTrayMenu()))
  } catch(e) {
    console.warn('createTray error:', e.message)
  }
}

function rebuildTrayMenu() {
  if (!tray) return Menu.buildFromTemplate([])
  const isVisible = panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()
  return Menu.buildFromTemplate([
    { label: isVisible ? '🙈  Скрыть панель' : '🪟  Показать панель', click: togglePanel },
    { type: 'separator' },
    { label: '🌗  Сменить ориентацию', click: () => {
        panelState.orientation = panelState.orientation === 'vertical' ? 'horizontal' : 'vertical'
        if (panelWindow && !panelWindow.isDestroyed()) {
          panelWindow.setResizable(panelState.orientation === 'vertical')
          if (panelState.orientation === 'vertical') {
            panelWindow.setMinimumSize(PANEL_MIN_W_VERTICAL, PANEL_MIN_H_VERTICAL)
          } else {
            panelWindow.setMinimumSize(0, PANEL_H_COLLAPSED)
          }
        }
        applyPanelBounds()
        if (panelWindow && !panelWindow.isDestroyed()) {
          panelWindow.webContents.send('panel:orientation-changed', panelState.orientation)
        }
      }
    },
    { type: 'separator' },
    { label: '⏻  Выход', click: () => { app.isQuitting = true; app.quit() } },
  ])
}

// ─── СТАРТ ─────────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  ensureDataDir()
  initEmptyDataFiles()
  createPanel()
  createTray()
  initReminders()
})

// Не закрываем приложение, пока жив трей — пользователь скрывает панель,
// но значок остаётся в трее для быстрого возврата.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !tray) app.quit()
})

// Обновляем меню трея при показе/скрытии панели — иначе «Скрыть/Показать»
// надпись врёт.
app.on('browser-window-show', () => { if (tray) tray.setContextMenu(rebuildTrayMenu()) })
app.on('browser-window-hide', () => { if (tray) tray.setContextMenu(rebuildTrayMenu()) })

