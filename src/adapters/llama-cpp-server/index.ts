import type { LoadedRegistryModel, ModelRegistryModelFactoryConfig } from '../../model-registry'
import { createManagedModel, createRemoteModel } from './model'
import type { LlamaCppServerModelOptions } from './types'

export type {
  LlamaCppServerManagedModelOptions,
  LlamaCppServerModelOptions,
  LlamaCppServerRemoteModelOptions,
} from './types'

export function llamaCppServerModel(options: LlamaCppServerModelOptions): ModelRegistryModelFactoryConfig {
  const capabilities = options.capabilities === undefined || options.capabilities === 'auto'
    ? undefined
    : options.capabilities

  return {
    kind: 'model-factory',
    info: {
      id: options.id,
      ...(options.aliases ? { aliases: options.aliases } : {}),
      ...(capabilities ? { capabilities } : {}),
    },
    preload: options.mode !== 'remote' && options.preload === true,
    async load(context) {
      const model = options.mode === 'remote'
        ? createRemoteModel(options)
        : await createManagedModel(options, context)

      return {
        model,
        resources: [model],
      } satisfies LoadedRegistryModel
    },
  }
}
