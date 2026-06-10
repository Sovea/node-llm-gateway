import type { JsonObject } from '../../types'

export const functionNamePattern = /^[a-zA-Z0-9_-]{1,64}$/

export function normalizeBasePath(basePath: string): string {
  const withSlash = basePath.startsWith('/') ? basePath : `/${basePath}`
  return withSlash.replace(/\/+$/, '')
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}
