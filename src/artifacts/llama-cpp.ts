import { createHash } from 'node:crypto'
import path from 'node:path'
import type { ResolveModelFileOptions as NodeResolveModelFileOptions } from 'node-llama-cpp'

export type LlamaCppArtifactRole = 'model' | 'mmproj'
export type LlamaCppArtifactResolveOptions = Omit<NodeResolveModelFileOptions, 'directory'>

export interface LlamaCppArtifactSource {
  source: string
  cacheId?: string
  resolve?: LlamaCppArtifactResolveOptions
}

export interface LlamaCppArtifacts {
  kind: 'llama.cpp-artifacts'
  model: LlamaCppArtifactSource
  mmproj?: LlamaCppArtifactSource
}

export interface ResolveLlamaCppArtifactsOptions {
  cacheDir?: string
}

export interface ResolvedLlamaCppArtifact {
  source: string
  path: string
}

export interface ResolvedLlamaCppArtifacts {
  kind: 'llama.cpp-artifacts'
  model: ResolvedLlamaCppArtifact
  mmproj?: ResolvedLlamaCppArtifact
}

export function llamaCppArtifacts(artifacts: Omit<LlamaCppArtifacts, 'kind'>): LlamaCppArtifacts {
  return {
    kind: 'llama.cpp-artifacts',
    ...artifacts,
  }
}

export async function resolveLlamaCppArtifacts(
  artifacts: LlamaCppArtifacts,
  options: ResolveLlamaCppArtifactsOptions = {},
): Promise<ResolvedLlamaCppArtifacts> {
  const model = await resolveLlamaCppArtifact(artifacts.model, options)
  const mmproj = artifacts.mmproj
    ? await resolveLlamaCppArtifact(artifacts.mmproj, options)
    : undefined

  return {
    kind: 'llama.cpp-artifacts',
    model,
    ...(mmproj ? { mmproj } : {}),
  }
}

async function resolveLlamaCppArtifact(
  artifact: LlamaCppArtifactSource,
  options: ResolveLlamaCppArtifactsOptions,
): Promise<ResolvedLlamaCppArtifact> {
  const { resolveModelFile } = await import('node-llama-cpp')
  const resolve = artifact.resolve ?? {}
  const directory = options.cacheDir
    ? getArtifactCacheDirectory(options.cacheDir, artifact)
    : undefined
  const resolverSource = getResolverSource(artifact.source)
  const artifactPath = await resolveModelFile(resolverSource, {
    ...resolve,
    directory,
    cli: resolve.cli ?? false,
  })

  return {
    source: artifact.source,
    path: artifactPath,
  }
}

function getArtifactCacheDirectory(cacheDir: string, artifact: LlamaCppArtifactSource): string {
  return path.join(cacheDir, 'artifacts', getArtifactCacheDirectoryName(artifact))
}

function getArtifactCacheDirectoryName(artifact: LlamaCppArtifactSource): string {
  const canonicalSource = canonicalizeArtifactSource(artifact.source)
  const readableName = slugify(artifact.cacheId ?? artifact.resolve?.fileName ?? getReadableSourceName(canonicalSource))
  const hashInput = [
    'artifact-cache:v1',
    artifact.cacheId ? `cacheId:${artifact.cacheId}` : undefined,
    artifact.resolve?.fileName ? `fileName:${artifact.resolve.fileName}` : undefined,
    `source:${canonicalSource}`,
  ].filter((part): part is string => part !== undefined).join('\n')
  const hash = createHash('sha256').update(hashInput).digest('hex').slice(0, 16)

  return `${readableName}-${hash}`
}

function canonicalizeArtifactSource(source: string): string {
  const trimmedSource = (recoverPathResolvedHuggingFaceSource(source) ?? source).trim().replace(/\\/g, '/')
  const queryIndex = trimmedSource.indexOf('?')
  if (queryIndex < 0) {
    return trimmedSource
  }

  const hashIndex = trimmedSource.indexOf('#', queryIndex)
  return hashIndex < 0
    ? trimmedSource.slice(0, queryIndex)
    : trimmedSource.slice(0, queryIndex) + trimmedSource.slice(hashIndex)
}

function getResolverSource(source: string): string {
  const huggingFaceFile = parseHuggingFaceFileSource(source)
  if (!huggingFaceFile) {
    return source
  }

  return [
    'hf:',
    huggingFaceFile.user,
    '/',
    huggingFaceFile.model,
    '/',
    huggingFaceFile.filePathParts.join('/'),
    huggingFaceFile.branch === 'main' ? '' : `#${huggingFaceFile.branch}`,
  ].join('')
}

function recoverPathResolvedHuggingFaceSource(source: string): string | undefined {
  const normalizedSource = source.trim().replace(/\\/g, '/')
  if (!isLikelyPathResolvedHuggingFaceSource(normalizedSource)) {
    return undefined
  }

  for (const marker of ['/hf:', '/huggingface:']) {
    const index = normalizedSource.lastIndexOf(marker)
    if (index >= 0) {
      return normalizedSource.slice(index + 1).replace(/^(hf|huggingface):\/+/u, '$1:')
    }
  }

  return undefined
}

function isLikelyPathResolvedHuggingFaceSource(normalizedSource: string): boolean {
  return /^[a-zA-Z]:\//u.test(normalizedSource)
    && (normalizedSource.includes('/hf:') || normalizedSource.includes('/huggingface:'))
}

function parseHuggingFaceFileSource(source: string): {
  user: string
  model: string
  branch: string
  filePathParts: string[]
} | undefined {
  const normalizedSource = canonicalizeArtifactSource(source)
  const prefix = ['hf://', 'huggingface://', 'hf:', 'huggingface:']
    .find((candidate) => normalizedSource.startsWith(candidate))
  if (!prefix) {
    return undefined
  }

  const content = normalizedSource.slice(prefix.length)
  const [contentWithoutFragment, fragment = ''] = content.split('#', 2)
  const [user, model, ...filePathParts] = contentWithoutFragment.split('/')
  if (!user || !model || filePathParts.length === 0 || model.includes(':')) {
    return undefined
  }

  return {
    user,
    model,
    branch: fragment || 'main',
    filePathParts,
  }
}

function getReadableSourceName(source: string): string {
  const normalizedSource = source.replace(/\\/g, '/')
  const withoutFragment = normalizedSource.split('#', 1)[0] ?? normalizedSource
  const lastSegment = withoutFragment.split('/').filter(Boolean).at(-1)
  return lastSegment ?? 'artifact'
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')

  return slug || 'artifact'
}
