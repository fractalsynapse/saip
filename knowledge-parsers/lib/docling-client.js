import { baseName } from './text.js'

/** The formatter replaces this placeholder with page-provenance comments. */
export const DOCLING_PAGE_BREAK = '<!-- SAIP_DOCLING_PAGE_BREAK -->'

const DEFAULT_TIMEOUT_MS = 900_000
const DEFAULT_POLL_MS = 1_000
const MODES = ['auto', 'docling', 'pdfjs']

const positiveInt = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

export function doclingConfig(env = process.env) {
  return {
    mode: String(env.SAIP_PDF_PARSER ?? 'auto').trim().toLowerCase() || 'auto',
    baseUrl: String(env.SAIP_DOCLING_BASE_URL ?? '').trim().replace(/\/+$/, ''),
    preset: String(env.SAIP_DOCLING_VLM_PRESET ?? 'granite_docling_v2_500m').trim() || 'granite_docling_v2_500m',
    timeoutMs: positiveInt(env.SAIP_DOCLING_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    pollMs: positiveInt(env.SAIP_DOCLING_POLL_MS, DEFAULT_POLL_MS),
    apiKey: String(env.SAIP_DOCLING_API_KEY ?? '').trim(),
  }
}

/**
 * auto: use Docling only when explicitly configured with a base URL.
 * docling: always accept PDFs so a missing/unreachable service fails visibly.
 * pdfjs: never accept; the always-local PDF.js plugin handles PDFs.
 * An unknown mode also accepts so process() can report the configuration error instead of silently
 * falling back to PDF.js.
 */
export function shouldUseDocling(env = process.env) {
  const cfg = doclingConfig(env)
  if (cfg.mode === 'pdfjs') return false
  if (cfg.mode === 'docling') return true
  if (cfg.mode === 'auto') return cfg.baseUrl.length > 0
  return true
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const errorText = async (response) => {
  try { return (await response.text()).slice(0, 600) } catch { return '' }
}

async function requestJson(url, init, deadline) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error('timed out waiting for docling service')
  let response
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(remaining) })
  } catch (error) {
    throw new Error(`docling request failed: ${error?.message ?? String(error)}`)
  }
  if (!response.ok) {
    const body = await errorText(response)
    throw new Error(`docling service returned ${response.status}${body ? `: ${body}` : ''}`)
  }
  try {
    return await response.json()
  } catch (error) {
    throw new Error(`docling service returned invalid JSON: ${error?.message ?? String(error)}`)
  }
}

/**
 * Submit a PDF to docling-serve's async file endpoint, poll the task and fetch the result.
 * The service and the gateway communicate over HTTP, so the Docling Python runtime never becomes
 * part of the Node gateway image and its vLLM version cannot disturb the serving engine.
 */
export async function convertPdfWithDocling(content, meta, env = process.env) {
  const cfg = doclingConfig(env)
  if (!MODES.includes(cfg.mode)) {
    throw new Error(`SAIP_PDF_PARSER must be one of ${MODES.join(', ')} (got "${cfg.mode}")`)
  }
  if (!cfg.baseUrl) {
    throw new Error('SAIP_DOCLING_BASE_URL is not configured; set it when SAIP_PDF_PARSER=docling')
  }

  const deadline = Date.now() + cfg.timeoutMs
  const headers = { accept: 'application/json', ...(cfg.apiKey ? { 'X-Api-Key': cfg.apiKey } : {}) }
  const form = new FormData()
  const fileName = baseName(meta.source) || 'upload.pdf'
  form.append('files', new Blob([content], { type: 'application/pdf' }), fileName)
  const fields = [
    ['from_formats', 'pdf'],
    ['to_formats', 'md'],
    ['to_formats', 'json'],
    ['image_export_mode', 'embedded'],
    ['include_images', 'true'],
    ['images_scale', '2'],
    ['pipeline', 'vlm'],
    ['vlm_pipeline_preset', cfg.preset],
    ['abort_on_error', 'true'],
    ['md_page_break_placeholder', DOCLING_PAGE_BREAK],
  ]
  for (const [key, value] of fields) form.append(key, value)

  const submitted = await requestJson(`${cfg.baseUrl}/v1/convert/file/async`, {
    method: 'POST', headers, body: form,
  }, deadline)
  // A future/simple service may answer synchronously; support that without changing the protocol.
  if (submitted && typeof submitted === 'object' && submitted.document) return submitted
  const taskId = submitted?.task_id
  if (!taskId) throw new Error('docling service did not return a task_id')

  let task = submitted
  for (;;) {
    const status = task?.task_status ?? task?.status
    if (status === 'success') break
    if (status === 'failure') {
      throw new Error(`docling task failed: ${task?.error_message ?? task?.error ?? 'unknown error'}`)
    }
    if (status !== 'pending' && status !== 'started') {
      throw new Error(`docling task returned unknown status: ${String(status)}`)
    }
    if (Date.now() >= deadline) throw new Error('timed out waiting for docling task')
    await sleep(Math.min(cfg.pollMs, Math.max(1, deadline - Date.now())))
    task = await requestJson(`${cfg.baseUrl}/v1/status/poll/${encodeURIComponent(taskId)}`, {
      method: 'GET', headers,
    }, deadline)
  }

  return await requestJson(`${cfg.baseUrl}/v1/result/${encodeURIComponent(taskId)}`, {
    method: 'GET', headers,
  }, deadline)
}
