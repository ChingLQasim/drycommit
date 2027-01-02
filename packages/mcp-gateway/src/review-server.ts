import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { DRYCOMMIT_PROTOCOL } from '@drycommit/core'
import type { CountersignBroker, ReviewEvent } from './countersign-broker.js'

const MAX_JSON_BODY_BYTES = 64 * 1024
const SSE_TICKET_TTL_MS = 30_000
const MAX_SSE_TICKETS = 256

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
}

export interface ReviewHttpServerOptions {
  readonly broker: CountersignBroker
  readonly host?: string
  readonly port?: number
  readonly webDistDir?: string
  readonly authToken?: string
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase())
}

function tokenEquals(expected: string, actual: string): boolean {
  const hashA = createHash('sha256').update(expected).digest()
  const hashB = createHash('sha256').update(actual).digest()
  return timingSafeEqual(hashA, hashB)
}

function resolveDefaultWebDistDir(): string | undefined {
  try {
    const require = createRequire(import.meta.url)
    const indexHtml = require.resolve('@drycommit/console-ui/web-dist')
    return path.dirname(indexHtml)
  } catch {
    return undefined
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
  if (!contentType.startsWith('application/json')) {
    throw new HttpStatusError(415, 'Content-Type must be application/json.')
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_JSON_BODY_BYTES) {
      throw new HttpStatusError(413, 'Request body exceeds 64 KB limit.')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpStatusError(400, 'Malformed JSON request body.')
  }
}

class HttpStatusError extends Error {
  public readonly statusCode: number
  public constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

export class ReviewHttpServer {
  private readonly broker: CountersignBroker
  private readonly host: string
  private readonly requestedPort: number
  private readonly webDistDir?: string
  private readonly authToken?: string
  private server?: Server
  private activeSseClients = new Set<ServerResponse>()
  private readonly sseTickets = new Map<string, number>()
  private unsubscribe?: () => void
  private keepaliveTimer?: NodeJS.Timeout
  private boundPort = 0

  public constructor(options: ReviewHttpServerOptions) {
    this.broker = options.broker
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 0
    this.webDistDir = options.webDistDir ?? resolveDefaultWebDistDir()
    this.authToken = options.authToken?.trim() || undefined
  }

  public get url(): string {
    return `http://${this.host}:${this.boundPort}`
  }

  public get port(): number {
    return this.boundPort
  }

  public async start(): Promise<string> {
    if (this.server) {
      return this.url
    }
    if (!isLoopbackHost(this.host) && !this.authToken) {
      throw new Error(
        `Refusing to bind review HTTP server to non-loopback host '${this.host}' without authToken (--console-token / DRYCOMMIT_CONSOLE_TOKEN).`,
      )
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })

    this.unsubscribe = this.broker.subscribe((event) => {
      this.broadcastEvent(event)
    })

    this.keepaliveTimer = setInterval(() => {
      for (const client of [...this.activeSseClients]) {
        if (client.writableEnded || client.destroyed) {
          this.activeSseClients.delete(client)
          continue
        }
        try {
          client.write(': keepalive\n\n')
        } catch {
          this.dropSseClient(client)
        }
      }
    }, 15_000)
    this.keepaliveTimer.unref()

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })

    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Failed to determine bound HTTP review server address.')
    }
    this.server = server
    this.boundPort = address.port
    return this.url
  }

  public async close(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = undefined
    }
    this.unsubscribe?.()
    this.unsubscribe = undefined

    for (const client of this.activeSseClients) {
      client.end()
    }
    this.activeSseClients.clear()
    this.sseTickets.clear()

    if (!this.server) {
      return
    }
    const server = this.server
    this.server = undefined
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    const rawUrl = req.url ?? '/'
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl, `http://${this.host}`)
    } catch {
      sendJson(res, 400, { error: 'Invalid URL.' })
      return
    }
    const pathname = parsedUrl.pathname

    try {
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { status: 'ok', protocol: DRYCOMMIT_PROTOCOL })
        return
      }

      if (pathname.startsWith('/api/') && !this.isAuthorized(req, parsedUrl)) {
        sendJson(res, 401, { error: 'Unauthorized: valid Bearer token required.' })
        return
      }

      if (method === 'GET' && pathname === '/api/reviews') {
        sendJson(res, 200, { items: this.broker.listReviews() })
        return
      }

      if (method === 'POST' && pathname === '/api/events/ticket') {
        if (!this.authToken) {
          sendJson(res, 200, { authRequired: false })
          return
        }
        sendJson(res, 200, { authRequired: true, ...this.issueSseTicket() })
        return
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        this.activeSseClients.add(res)
        const cleanup = () => {
          this.activeSseClients.delete(res)
        }
        req.on('close', cleanup)
        res.on('close', cleanup)
        res.on('error', () => {
          this.dropSseClient(res)
        })
        this.writeSse(res, {
          type: 'snapshot',
          items: this.broker.listReviews(),
        })
        return
      }

      const decisionMatch = /^\/api\/reviews\/([^/]+)\/decision$/.exec(pathname)
      if (method === 'POST' && decisionMatch) {
        const planToken = decodeURIComponent(decisionMatch[1]!)
        const body = await readJsonBody(req)
        if (
          body === null ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          typeof (body as Record<string, unknown>).approved !== 'boolean'
        ) {
          throw new HttpStatusError(
            400,
            'Expected JSON object { approved: boolean, feedback?: string }.',
          )
        }
        const record = body as Record<string, unknown>
        if (
          record.feedback !== undefined &&
          typeof record.feedback !== 'string'
        ) {
          throw new HttpStatusError(400, 'Optional feedback must be a string.')
        }
        const existing = this.broker.getReview(planToken)
        if (!existing) {
          throw new HttpStatusError(404, `Review item '${planToken}' not found.`)
        }
        try {
          const decision = this.broker.submitDecision(planToken, {
            approved: record.approved as boolean,
            feedback: record.feedback as string | undefined,
          })
          sendJson(res, 200, decision)
        } catch (error) {
          throw new HttpStatusError(
            409,
            error instanceof Error ? error.message : 'Decision conflict.',
          )
        }
        return
      }

      if (method === 'GET' || method === 'HEAD') {
        const served = await this.serveStaticAsset(pathname, method === 'HEAD', res)
        if (served) {
          return
        }
      }

      sendJson(res, 404, { error: 'Not found.' })
    } catch (error) {
      if (error instanceof HttpStatusError) {
        sendJson(res, error.statusCode, { error: error.message })
        return
      }
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : 'Internal server error.',
      })
    }
  }

  private async serveStaticAsset(
    pathname: string,
    headOnly: boolean,
    res: ServerResponse,
  ): Promise<boolean> {
    if (!this.webDistDir) {
      return false
    }
    const rootResolved = path.resolve(this.webDistDir)
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    const candidate = path.resolve(rootResolved, relative)
    if (candidate !== rootResolved && !candidate.startsWith(rootResolved + path.sep)) {
      sendJson(res, 403, { error: 'Forbidden.' })
      return true
    }

    let targetPath = candidate
    try {
      const info = await stat(targetPath)
      if (!info.isFile()) {
        targetPath = path.join(rootResolved, 'index.html')
      }
    } catch {
      if (pathname.startsWith('/api/')) {
        return false
      }
      targetPath = path.join(rootResolved, 'index.html')
    }

    try {
      const data = await readFile(targetPath)
      const ext = path.extname(targetPath).toLowerCase()
      const headers: Record<string, string> = {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      }
      if (ext === '.html') {
        headers['Referrer-Policy'] = 'no-referrer'
      }
      res.writeHead(200, headers)
      if (headOnly) {
        res.end()
      } else {
        res.end(data)
      }
      return true
    } catch {
      return false
    }
  }

  private issueSseTicket(): { ticket: string; expiresAtEpochMs: number } {
    const now = Date.now()
    for (const [ticket, expiresAt] of this.sseTickets.entries()) {
      if (expiresAt <= now) {
        this.sseTickets.delete(ticket)
      }
    }
    while (this.sseTickets.size >= MAX_SSE_TICKETS) {
      const oldest = this.sseTickets.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.sseTickets.delete(oldest)
    }
    const ticket = `sse_${randomBytes(24).toString('base64url')}`
    const expiresAtEpochMs = now + SSE_TICKET_TTL_MS
    this.sseTickets.set(ticket, expiresAtEpochMs)
    return { ticket, expiresAtEpochMs }
  }

  private consumeSseTicket(ticket: string): boolean {
    const expiresAt = this.sseTickets.get(ticket)
    this.sseTickets.delete(ticket)
    return expiresAt !== undefined && expiresAt > Date.now()
  }

  private isAuthorized(req: IncomingMessage, parsedUrl: URL): boolean {
    if (!this.authToken) {
      return true
    }
    const authHeader = req.headers.authorization
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const provided = authHeader.slice('Bearer '.length).trim()
      if (provided.length > 0 && tokenEquals(this.authToken, provided)) {
        return true
      }
    }
    if (parsedUrl.pathname === '/api/events' && req.method === 'GET') {
      const ticket = parsedUrl.searchParams.get('ticket')
      if (ticket && this.consumeSseTicket(ticket)) {
        return true
      }
      const queryToken = parsedUrl.searchParams.get('token')
      if (queryToken && tokenEquals(this.authToken, queryToken)) {
        return true
      }
    }
    return false
  }

  private dropSseClient(res: ServerResponse): void {
    this.activeSseClients.delete(res)
    if (!res.destroyed) {
      res.destroy()
    }
  }

  private broadcastEvent(event: ReviewEvent): void {
    for (const client of [...this.activeSseClients]) {
      this.writeSse(client, event)
    }
  }

  private writeSse(res: ServerResponse, event: ReviewEvent): void {
    if (res.writableEnded || res.destroyed) {
      this.activeSseClients.delete(res)
      return
    }
    try {
      if (event.type === 'snapshot') {
        res.write(`event: snapshot\ndata: ${JSON.stringify({ items: event.items })}\n\n`)
      } else if (event.type === 'review-removed') {
        res.write(`event: review-removed\ndata: ${JSON.stringify({ planToken: event.planToken })}\n\n`)
      } else {
        res.write(`event: review-updated\ndata: ${JSON.stringify(event.item)}\n\n`)
      }
    } catch {
      this.dropSseClient(res)
    }
  }
}
