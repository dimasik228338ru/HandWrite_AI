import https from 'node:https'
import { randomUUID } from 'node:crypto'

const OAUTH_URL = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth'
const API_BASE = 'https://gigachat.devices.sberbank.ru/api/v1'
const MODEL = 'GigaChat-2-Pro'

const ALLOWED_GRADES = ['Отлично', 'Хорошо', 'Средний', 'Улучшить']
const ALLOWED_MIME = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
}
const MAX_IMAGE_BYTES = 15 * 1024 * 1024
const NO_HANDWRITING = 'На изображении не обнаружен рукописный текст'

const SYSTEM_PROMPT =
  'Сначала проверь, виден ли на изображении рукописный текст. ' +
  'Если рукописного текста нет, изображение пустое или слишком размыто, чтобы уверенно распознать рукописный текст, ' +
  'либо на нём только печатный текст и/или посторонние объекты, верни строго одну фразу: ' +
  `${NO_HANDWRITING}\n` +
  'Не добавляй кавычки, знаки препинания, JSON, Markdown или пояснения. Не выдумывай оценки или советы и не продолжай анализ. ' +
  'Только если рукописный текст отчётливо виден, оцени почерк строго по трём критериям: Разборчивость, Ровность строк, Интервалы. ' +
  'Для каждого критерия выбери одно значение из списка: "Отлично", "Хорошо", "Средний", "Улучшить". ' +
  'Составь ровно 4 коротких совета по улучшению этого почерка. ' +
  'Верни ответ строго в формате чистого JSON без markdown-тегов и лишнего текста: ' +
  '{"legibility": "...", "alignment": "...", "spacing": "...", "recommendations": [{"title": "...", "description": "..."}]}'

// Серверы Сбера используют сертификаты НУЦ Минцифры, которых нет в стандартном
// хранилище Node.js, поэтому проверка сертификата отключена только для этого агента.
let sberAgent
function getAgent() {
  if (!sberAgent) sberAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true })
  return sberAgent
}

// Кэш токена между «тёплыми» вызовами функции (токен живёт ~30 минут).
let cachedToken = null

class ApiError extends Error {
  constructor(message, status = 502) {
    super(message)
    this.status = status
  }
}

function sberRequest(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method, headers, agent: getAgent(), timeout: 55_000 },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = text ? JSON.parse(text) : null
          } catch {
            /* не JSON */
          }
          resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, text, json })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('Превышено время ожидания ответа GigaChat')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt - Date.now() > 60_000) return cachedToken.value

  const authKey = process.env.GIGACHAT_AUTH_KEY
  if (!authKey) throw new ApiError('На сервере не настроен ключ доступа к GigaChat.', 500)

  const body = 'scope=GIGACHAT_API_PERS'
  const res = await sberRequest(OAUTH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${authKey}`,
      RqUID: randomUUID(),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
  })

  if (!res.ok || !res.json?.access_token) {
    console.error('GigaChat OAuth error', res.status, res.text?.slice(0, 500))
    throw new ApiError('Не удалось авторизоваться в GigaChat. Попробуйте позже.')
  }

  cachedToken = {
    value: res.json.access_token,
    expiresAt: Number(res.json.expires_at) || Date.now() + 25 * 60_000,
  }
  return cachedToken.value
}

async function uploadFile(token, buffer, mimeType, filename) {
  const boundary = `----HandWriteAI${randomUUID().replace(/-/g, '')}`
  const safeName = filename.replace(/["\r\n\\]/g, '_')
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="purpose"\r\n\r\n` +
      `general\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  const body = Buffer.concat([head, buffer, tail])

  const res = await sberRequest(`${API_BASE}/files`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
    },
    body,
  })

  if (!res.ok || !res.json?.id) {
    console.error('GigaChat upload error', res.status, res.text?.slice(0, 500))
    throw new ApiError('Не удалось загрузить изображение в GigaChat.')
  }
  return res.json.id
}

async function deleteFile(token, fileId) {
  try {
    await sberRequest(`${API_BASE}/files/${encodeURIComponent(fileId)}/delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    })
  } catch (err) {
    console.warn('GigaChat file delete failed', err?.message)
  }
}

async function askModel(token, fileId) {
  const payload = JSON.stringify({
    model: MODEL,
    temperature: 0.2,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: 'Проверь изображение на наличие рукописного текста и следуй правилам анализа.', attachments: [fileId] },
    ],
  })

  const res = await sberRequest(`${API_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
    body: payload,
  })

  const content = res.json?.choices?.[0]?.message?.content
  if (!res.ok || typeof content !== 'string') {
    console.error('GigaChat completion error', res.status, res.text?.slice(0, 500))
    throw new ApiError('GigaChat не смог обработать изображение. Попробуйте другое фото.')
  }
  return content
}

function parseModelAnswer(raw) {
  const text = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()

  if (text === NO_HANDWRITING) throw new ApiError(NO_HANDWRITING, 422)

  let data
  try {
    data = JSON.parse(text)
  } catch {
    // На случай, если модель добавила текст вокруг JSON — берём первый объект.
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start === -1 || end <= start) throw new ApiError('GigaChat вернул ответ в неожиданном формате.')
    try {
      data = JSON.parse(text.slice(start, end + 1))
    } catch {
      throw new ApiError('GigaChat вернул ответ в неожиданном формате.')
    }
  }

  const grade = (v) => {
    const s = String(v ?? '').trim()
    return ALLOWED_GRADES.find((g) => g.toLowerCase() === s.toLowerCase()) || 'Средний'
  }

  const recommendations = (Array.isArray(data.recommendations) ? data.recommendations : [])
    .map((r) => ({
      title: String(r?.title ?? '').trim(),
      description: String(r?.description ?? '').trim(),
    }))
    .filter((r) => r.title || r.description)
    .slice(0, 4)

  if (recommendations.length === 0) throw new ApiError('GigaChat не вернул рекомендаций. Попробуйте ещё раз.')

  return {
    legibility: grade(data.legibility),
    alignment: grade(data.alignment),
    spacing: grade(data.spacing),
    recommendations,
  }
}

async function readImage(req) {
  const contentType = req.headers.get('content-type') || ''

  if (contentType.includes('multipart/form-data')) {
    const form = await req.formData()
    const file = form.get('file') || form.get('image')
    if (!file || typeof file === 'string') throw new ApiError('Файл изображения не найден в запросе.', 400)
    return {
      buffer: Buffer.from(await file.arrayBuffer()),
      mimeType: (file.type || '').toLowerCase(),
      filename: file.name || '',
    }
  }

  let body
  try {
    body = await req.json()
  } catch {
    throw new ApiError('Некорректный формат запроса.', 400)
  }

  let base64 = String(body?.image || '')
  let mimeType = String(body?.mimeType || '').toLowerCase()
  const match = base64.match(/^data:([^;]+);base64,(.*)$/s)
  if (match) {
    mimeType = mimeType || match[1].toLowerCase()
    base64 = match[2]
  }
  if (!base64) throw new ApiError('Изображение не передано.', 400)

  return { buffer: Buffer.from(base64, 'base64'), mimeType, filename: String(body?.filename || '') }
}

export default async (req) => {
  if (req.method !== 'POST') {
    return Response.json({ error: 'Метод не поддерживается. Используйте POST.' }, { status: 405 })
  }

  let token
  let fileId
  try {
    const { buffer, mimeType, filename } = await readImage(req)

    const ext = ALLOWED_MIME[mimeType]
    if (!ext) throw new ApiError('Поддерживаются только изображения JPG, PNG, WEBP, GIF, BMP или TIFF.', 400)
    if (buffer.length === 0) throw new ApiError('Файл изображения пустой.', 400)
    if (buffer.length > MAX_IMAGE_BYTES) throw new ApiError('Изображение слишком большое (максимум 15 МБ).', 413)

    const name = /\.[a-z0-9]+$/i.test(filename) ? filename : `handwriting.${ext}`
    const normalizedMime = mimeType === 'image/jpg' ? 'image/jpeg' : mimeType

    token = await getAccessToken()
    fileId = await uploadFile(token, buffer, normalizedMime, name)
    const raw = await askModel(token, fileId)
    const result = parseModelAnswer(raw)

    return Response.json(result)
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 502
    const message =
      err instanceof ApiError ? err.message : 'Сервис анализа временно недоступен. Попробуйте позже.'
    if (!(err instanceof ApiError)) console.error('analyze-handwriting failed', err)
    return Response.json({ error: message }, { status })
  } finally {
    if (token && fileId) await deleteFile(token, fileId)
  }
}

export const config = {
  path: '/api/analyze-handwriting',
}
