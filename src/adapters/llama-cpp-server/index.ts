import { createManagedBackend, createRemoteBackend } from './model'
import type { LlamaCppServerBackendOptions } from './types'

export type {
  LlamaCppServerManagedBackendOptions,
  LlamaCppServerBackendOptions,
  LlamaCppServerRemoteBackendOptions,
} from './types'

export function llamaCppServerBackend(options: LlamaCppServerBackendOptions) {
  return options.mode === 'remote'
    ? createRemoteBackend(options)
    : createManagedBackend(options)
}

export function defineLlamaCppServerBackend(options: LlamaCppServerBackendOptions) {
  return llamaCppServerBackend(options)
}
