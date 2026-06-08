import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { createGateway } from '../gateway'
import type { CreateGatewayAppOptions, ServeGatewayOptions } from '../types'

export interface ServedGateway {
  app: Hono
  gateway: ReturnType<typeof createGateway>
  server: ReturnType<typeof serve>
  url: string
  ready: Promise<void>
  close(): Promise<void>
}

export function createGatewayApp(options: CreateGatewayAppOptions): Hono {
  const gateway = createGateway(options)
  return bindGatewayToHono(gateway)
}

export function serveGateway(options: ServeGatewayOptions): ServedGateway {
  const gateway = createGateway(options)
  const app = bindGatewayToHono(gateway)

  const port = options.port ?? 8080
  const hostname = options.hostname ?? '127.0.0.1'
  let url = `http://${hostname}:${port}`
  let resolveReady: () => void
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve
  })
  const server = serve({
    fetch: app.fetch,
    port,
    hostname,
  }, (address) => {
    url = `http://${hostname}:${address.port}`
    resolveReady()
  })

  return {
    app,
    gateway,
    server,
    get url() {
      return url
    },
    ready,
    close() {
      return new Promise((resolve, reject) => {
        server.close((error?: Error) => {
          if (error) {
            reject(error)
            return
          }
          resolve()
        })
      })
    },
  }
}

function bindGatewayToHono(gateway: ReturnType<typeof createGateway>): Hono {
  const app = new Hono()

  for (const route of gateway.routes) {
    app.on(route.method, route.path, (context) => route.handle(context.req.raw))
  }

  app.notFound((context) => {
    return context.json({ error: 'Not found' }, 404)
  })

  return app
}
