import type { GatewayModelCapabilities } from '../../types'

export const defaultHost = '127.0.0.1'
export const defaultStartupTimeoutMs = 120_000
export const gracefulShutdownTimeoutMs = 2_000

export const defaultCapabilities: GatewayModelCapabilities = {
  inputModalities: ['text'],
  outputModalities: ['text'],
  features: ['streaming'],
}
