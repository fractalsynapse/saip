import { baseName } from './text.js'
import { doclingFormatFor } from './docling-formats.js'

/** The formatter replaces this placeholder with page-provenance comments. */
export const DOCLING_PAGE_BREAK = '<!-- SAIP_DOCLING_PAGE_BREAK -->'

/** Output formats exposed as content fields by the Docling 1.43.0 file API. */
export const DOCLING_CONTENT_FORMATS = ['md', 'json', 'html', 'text', 'doctags', 'doclang']
export const DOCLING_RENDER_FORMATS = ['md', 'json', 'html', 'yaml', 'html_split_page', 'text', 'doctags', 'vtt', 'doclang', 'dclx', 'chunks', 'latex']
const CONTENT_FIELDS = {
  md: 'md_content', json: 'json_content', html: 'html_content', text: 'text_content',
  doctags: 'doctags_content', doclang: 'doclang_content',
  yaml: 'yaml_content', html_split_page: 'html_split_page_content', vtt: 'vtt_content',
  dclx: 'dclx_content', chunks: 'chunks_content', latex: 'latex_content',
}

const DEFAULT_TIMEOUT_MS = 1_800_000
const DEFAULT_POLL_MS = 1_000

/**
 * Named Docling conversion failure. The ingestion service uses these fields to record a
 * retrievable failure with the task id and server message.
 */
export class DoclingError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'DoclingError'
    this.code = code
    this.taskId = options.taskId
    this.task_id = options.taskId
    this.serverMessage = options.serverMessage
    this.server_message = options.serverMessage
    this.phase = options.phase
    this.formatter = options.formatter
  }
}

const positiveInt = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

export function doclingConfig(env = process.env) {
  return {
    baseUrl: String(env.SAIP_DOCLING_BASE_URL ?? '').trim().replace(/\/+$/, ''),
    preset: String(env.SAIP_DOCLING_VLM_PRESET ?? 'granite_docling_v2_500m').trim() || 'granite_docling_v2_500m',
    timeoutMs: positiveInt(env.SAIP_DOCLING_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    pollMs: positiveInt(env.SAIP_DOCLING_POLL_MS, DEFAULT_POLL_MS),
    apiKey: String(env.SAIP_DOCLING_API_KEY ?? '').trim(),
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const errorText = async (response) => {
  try { return (await response.text()).slice(0, 600) } catch { return '' }
}

async function requestJson(url, init, deadline, context = {}) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new DoclingError('docling_timeout', 'timed out waiting for docling service', context)
  let response
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(remaining) })
  } catch (error) {
    const message = error?.message ?? String(error)
    const timedOut = error?.name === 'AbortError' || error?.name === 'TimeoutError' || /timed? ?out|aborted/i.test(message)
    throw new DoclingError(
      timedOut ? 'docling_timeout' : 'docling_unreachable',
      `docling request failed: ${message}`,
      context,
    )
  }
  if (!response.ok) {
    const body = await errorText(response)
    throw new DoclingError(
      'docling_http_error',
      `docling service returned ${response.status}${body ? `: ${body}` : ''}`,
      { ...context, serverMessage: body || undefined },
    )
  }
  try {
    return await response.json()
  } catch (error) {
    throw new DoclingError(
      'docling_malformed_response',
      `docling service returned invalid JSON: ${error?.message ?? String(error)}`,
      context,
    )
  }
}

/**
 * Submit a PDF to docling-serve's async file endpoint, poll the task and fetch the result.
 * The service and the gateway communicate over HTTP, so the Docling Python runtime never becomes
 * part of the Node gateway image and its vLLM version cannot disturb the serving engine.
 */
export async function convertWithDocling(content, meta, env = process.env, options = {}) {
  const cfg = doclingConfig(env)
  if (!cfg.baseUrl) {
    throw new DoclingError('docling_not_configured', 'SAIP_DOCLING_BASE_URL is not configured; Docling is the only PDF parser')
  }

  const deadline = Date.now() + cfg.timeoutMs
  const headers = { accept: 'application/json', ...(cfg.apiKey ? { 'X-Api-Key': cfg.apiKey } : {}) }
  const form = new FormData()
  const inputFormat = doclingFormatFor(meta)
  if (!inputFormat) {
    throw new DoclingError('docling_unsupported_format', `Docling does not have a mapped input format for ${meta?.source ?? meta?.ext ?? 'this file'}`)
  }
  const fileName = baseName(meta.source) || 'upload.bin'
  form.append('files', new Blob([content], { type: inputFormat === 'pdf' ? 'application/pdf' : 'application/octet-stream' }), fileName)
  // DocLang/DCLX/Docling JSON are native document-model inputs: rendering them
  // must not invoke the VLM. The initial source conversion uses the VLM pipeline.
  const nativeInput = ['xml_doclang', 'dclx', 'json_docling'].includes(inputFormat)
  const outputFormats = options.toFormats ?? ['doclang', 'md', 'json']
  const fields = [
    ['from_formats', inputFormat],
    ...outputFormats.map((format) => ['to_formats', format]),
    ['image_export_mode', 'embedded'],
    ['include_images', 'true'],
    ['images_scale', '2'],
    ...(nativeInput ? [] : [['pipeline', 'vlm'], ['vlm_pipeline_preset', cfg.preset]]),
    ['abort_on_error', 'true'],
    ['md_page_break_placeholder', DOCLING_PAGE_BREAK],
  ]
  for (const [key, value] of fields) form.append(key, value)

  const submitted = await requestJson(`${cfg.baseUrl}/v1/convert/file/async`, {
    method: 'POST', headers, body: form,
  }, deadline, { phase: 'submit' })
  // A future/simple service may answer synchronously; support that without changing the protocol.
  if (submitted && typeof submitted === 'object' && submitted.document) return submitted
  const taskId = submitted?.task_id
  if (!taskId) {
    throw new DoclingError('docling_malformed_response', 'docling service did not return a task_id', {
      phase: 'submit', serverMessage: submitted == null ? 'empty response' : JSON.stringify(submitted).slice(0, 600),
    })
  }

  let task = submitted
  for (;;) {
    const status = task?.task_status ?? task?.status
    if (status === 'success') break
    if (status === 'failure') {
      const serverMessage = typeof task?.error_message === 'string'
        ? task.error_message
        : (typeof task?.error === 'string' ? task.error : (task?.failure ? JSON.stringify(task.failure).slice(0, 600) : undefined))
      throw new DoclingError('docling_task_failed', `docling task failed: ${serverMessage || 'unknown error'}`, {
        taskId, serverMessage, phase: 'poll',
      })
    }
    if (status !== 'pending' && status !== 'started') {
      throw new DoclingError('docling_malformed_response', `docling task returned unknown status: ${String(status)}`, {
        taskId, phase: 'poll',
      })
    }
    if (Date.now() >= deadline) {
      throw new DoclingError('docling_timeout', 'timed out waiting for docling task', { taskId, phase: 'poll' })
    }
    await sleep(Math.min(cfg.pollMs, Math.max(1, deadline - Date.now())))
    task = await requestJson(`${cfg.baseUrl}/v1/status/poll/${encodeURIComponent(taskId)}`, {
      method: 'GET', headers,
    }, deadline, { phase: 'poll', taskId })
  }

  const result = await requestJson(`${cfg.baseUrl}/v1/result/${encodeURIComponent(taskId)}`, {
    method: 'GET', headers,
  }, deadline, { phase: 'result', taskId })
  if (!result || typeof result !== 'object' || (!result.document && !result.content)) {
    throw new DoclingError('docling_malformed_result', 'docling result did not include a document', {
      taskId, phase: 'result',
      ...(Array.isArray(result?.errors) && result.errors.length ? { serverMessage: JSON.stringify(result.errors).slice(0, 600) } : {}),
    })
  }
  try { Object.defineProperty(result, '__saipTaskId', { value: taskId, enumerable: false, configurable: true }) } catch { /* ignore */ }
  return result
}

/**
 * Re-render a stored DocLang XML document through the Docling service. The
 * input is native DocLang, so no layout/VLM model is involved; only the
 * deterministic document-model serializer runs.
 */
export async function renderDocLangWithDocling(doclang, format, env = process.env) {
  if (!DOCLING_RENDER_FORMATS.includes(format)) {
    throw new DoclingError('docling_unsupported_output', `Docling output format "${format}" is not supported`)
  }
  const result = await convertWithDocling(
    Buffer.from(doclang, 'utf8'),
    { sourceType: 'document', source: 'document.dclg.xml', ext: '.xml' },
    env,
    { toFormats: [format] },
  )
  const document = result?.document ?? result?.content ?? result
  const field = CONTENT_FIELDS[format]
  const content = document?.[field]
  if (content === undefined || content === null || content === '') {
    throw new DoclingError(
      'docling_output_unavailable',
      `docling result did not include ${field ?? format} for requested format "${format}"`,
      { phase: 'result' },
    )
  }
  return { format, content, document, status: result?.status }
}

/** Backwards-compatible name for the original PDF-only entry point. */
export const convertPdfWithDocling = convertWithDocling
