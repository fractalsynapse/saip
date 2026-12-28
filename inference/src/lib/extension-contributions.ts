/**
 * Inference-target extension contribution validation (#422).
 *
 * Extension packages contribute plain objects under the public `@saip/extensions` contracts;
 * this gateway validates their shape and names before registering them. Built-in names are not
 * overridable, and a malformed contribution refuses startup rather than disappearing.
 */
import type { ExtensionTargetContribution } from '@saip/extensions'
import type {
  ChunkerContribution,
  DocumentProcessorContribution,
  KnowledgeSourceContribution,
  ReviewTaskContribution,
} from '@saip/extensions'
import type { WorkflowMetricPlugin } from '@saip/shared'
import { BUILTIN_PROCESSORS } from './doc-processors.js'

export interface InferenceContributionRegistry {
  documentProcessors: DocumentProcessorContribution[]
  knowledgeSources: Record<string, KnowledgeSourceContribution>
  chunkers: Record<string, ChunkerContribution>
  reviewTasks: Record<string, ReviewTaskContribution>
  metricPlugins: WorkflowMetricPlugin[]
}

const BUILTIN_SOURCE_TYPES = ['uploads', 'git', 'arxiv']
const BUILTIN_CHUNKER_NAMES = ['paragraph', 'structure-aware']

const isRecord = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)

export function validateInferenceContributions(contributions: ExtensionTargetContribution[]): InferenceContributionRegistry {
  const documentProcessors: DocumentProcessorContribution[] = []
  const knowledgeSources: Record<string, KnowledgeSourceContribution> = {}
  const chunkers: Record<string, ChunkerContribution> = {}
  const reviewTasks: Record<string, ReviewTaskContribution> = {}
  const metricPlugins: WorkflowMetricPlugin[] = []
  const processorNames = new Set(BUILTIN_PROCESSORS.map((processor) => processor.name))
  const sourceTypes = new Set(BUILTIN_SOURCE_TYPES)
  const chunkerNames = new Set(BUILTIN_CHUNKER_NAMES)

  for (const contribution of contributions) {
    const value = contribution.value
    switch (contribution.kind) {
      case 'document-processor': {
        if (!isRecord(value) || value.name !== contribution.name
          || typeof value.accepts !== 'function' || typeof value.process !== 'function'
          || typeof value.name !== 'string' || value.name.trim() === ''
          || (value.priority !== undefined && (typeof value.priority !== 'number' || !Number.isFinite(value.priority)))) {
          throw new Error(`invalid extension contribution: document-processor "${contribution.name}" does not implement the document processor contract`)
        }
        if (processorNames.has(value.name)) {
          throw new Error(`invalid extension contribution: document processor "${value.name}" is already registered by the gateway or another extension`)
        }
        processorNames.add(value.name)
        documentProcessors.push(value as DocumentProcessorContribution)
        break
      }
      case 'knowledge-source': {
        if (!isRecord(value) || value.type !== contribution.name || typeof value.sync !== 'function'
          || typeof contribution.name !== 'string' || contribution.name.trim() === '') {
          throw new Error(`invalid extension contribution: knowledge-source "${contribution.name}" must declare type === name and a sync function`)
        }
        if (sourceTypes.has(value.type)) {
          throw new Error(`invalid extension contribution: knowledge source type "${value.type}" is already registered by the gateway or another extension`)
        }
        sourceTypes.add(value.type)
        knowledgeSources[value.type] = value as KnowledgeSourceContribution
        break
      }
      case 'chunker': {
        if (!isRecord(value) || value.name !== contribution.name
          || typeof value.accepts !== 'function' || typeof value.chunk !== 'function'
          || typeof value.name !== 'string' || value.name.trim() === '') {
          throw new Error(`invalid extension contribution: chunker "${contribution.name}" does not implement the chunker contract`)
        }
        if (chunkerNames.has(value.name)) {
          throw new Error(`invalid extension contribution: chunker "${value.name}" is already registered by the gateway or another extension`)
        }
        chunkerNames.add(value.name)
        chunkers[value.name] = value as ChunkerContribution
        break
      }
      case 'review-task': {
        if (!isRecord(value) || value.name !== contribution.name
          || (value.kind !== 'success' && value.kind !== 'reaction')
          || typeof value.prompt !== 'function' || typeof value.parse !== 'function'
          || !isRecord(value.responseSchema) || typeof value.responseSchema.name !== 'string'
          || !isRecord(value.responseSchema.schema)
          || typeof value.name !== 'string' || value.name.trim() === '') {
          throw new Error(`invalid extension contribution: review-task "${contribution.name}" does not implement the review task contract`)
        }
        if (reviewTasks[value.name]) {
          throw new Error(`invalid extension contribution: review task "${value.name}" is already registered by another extension`)
        }
        reviewTasks[value.name] = value as ReviewTaskContribution
        break
      }
      case 'metric-plugin': {
        if (!isRecord(value) || value.id !== contribution.name || typeof value.install !== 'function'
          || !Array.isArray(value.workflows) || !Array.isArray(value.descriptors)) {
          throw new Error(`invalid extension contribution: metric-plugin "${contribution.name}" does not implement the metric plugin contract`)
        }
        metricPlugins.push(value as unknown as WorkflowMetricPlugin)
        break
      }
      default:
        throw new Error(`invalid extension contribution: inference target does not accept kind "${contribution.kind}" ("${contribution.name}")`)
    }
  }
  return { documentProcessors, knowledgeSources, chunkers, reviewTasks, metricPlugins }
}

/** Every configured knowledge source type must have a built-in or contributed implementation. */
export function assertKnowledgeSourcesRegistered(
  collections: Array<{ name: string; kind: string; sources?: Array<{ type?: unknown }> }>,
  registry: InferenceContributionRegistry,
): void {
  const known = new Set([...BUILTIN_SOURCE_TYPES, ...Object.keys(registry.knowledgeSources)])
  for (const collection of collections) {
    if (collection.kind !== 'knowledge') continue
    for (let index = 0; index < (collection.sources ?? []).length; index++) {
      const type = collection.sources?.[index]?.type
      if (typeof type !== 'string' || !known.has(type)) {
        throw new Error(
          `invalid composition config: unknown_source_type@collections["${collection.name}"].sources[${index}].type: ` +
          `collection source type "${String(type)}" is not registered by the inference gateway or an extension package`,
        )
      }
    }
  }
}
