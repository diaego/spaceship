#!/usr/bin/env node
/**
 * Serves an OpenAI-style /v1/chat/completions on localhost and answers each request with a headless `claude -p` run, so the app
 * flies on the Claude subscription this machine is logged into instead of an API key.
 *
 *   node scripts/claude-bridge.mjs            (port 7331, or CLAUDE_BRIDGE_PORT)
 *
 * Each run is stripped bare: no tools, no MCP, no settings, no CLAUDE.md, no auto-memory, no saved session, so nothing personal
 * reaches the prompt. `response_format.json_schema` is put in the message, and the JSON object in the reply is returned.
 *
 * Warm pool: starting `claude` costs ~0.4 s, so for every (model, system prompt, schema) seen recently a few processes are started
 * ahead and wait idle. A request takes one, which still has a clean slate (one request per process, no memory between calls),
 * and a replacement starts in the background.
 */
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { tmpdir } from "node:os"

const PORT = Number(process.env.CLAUDE_BRIDGE_PORT ?? 7331)
const DEFAULT_MODEL = "haiku"
const MAX_RUNNING = Number(process.env.CLAUDE_BRIDGE_PARALLEL ?? 6)
const WARM_PER_KIND = Number(process.env.CLAUDE_BRIDGE_WARM ?? 2)
const MAX_KINDS = 8
const IDLE_MS = 5 * 60_000
const ALLOWED_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/

let running = 0
/** Idle started processes by kind, most recently used kind last. */
const pool = new Map()
const waiting = []

createServer(async (request, response) => {
  const origin = request.headers.origin
  if (origin && ALLOWED_ORIGIN.test(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin)
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization")
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
  } else if (origin) return end(response, 403, { error: "origin not allowed" })

  if (request.method === "OPTIONS") return end(response, 204)
  if (request.method === "GET" && request.url === "/health") return end(response, 200, { ok: true })
  if (request.method !== "POST" || !request.url?.startsWith("/v1/chat/completions")) return end(response, 404, { error: "not found" })

  let body
  try {
    body = JSON.parse(await textOf(request))
  } catch {
    return end(response, 400, { error: "invalid JSON" })
  }

  const closed = new AbortController()
  response.on("close", () => closed.abort())
  await slot(closed.signal)
  if (closed.signal.aborted) return release()
  try {
    await answer(body, response, closed.signal)
  } finally {
    release()
  }
}).listen(PORT, "127.0.0.1", () => console.log(`claude bridge on http://localhost:${PORT}/v1/chat/completions (model ${DEFAULT_MODEL})`))

async function answer(body, response, signal) {
  const system = body.messages
    .filter(({ role }) => role === "system")
    .map(({ content }) => content)
    .join("\n\n")
  const user = body.messages.filter(({ role }) => role !== "system").flatMap(({ content }) => blocksOf(content))
  const schema = body.response_format?.json_schema?.schema
  const started = Date.now()

  // The schema goes in the message, not the arguments, so every judge call shares one kind of warm process however its questions vary.
  const args = argsOf({ model: body.model || DEFAULT_MODEL, system: schema ? `${system}\n\n${JSON_RULE}` : system })
  const { child, warm } = take(args)
  signal.addEventListener("abort", () => child.kill())
  const content = schema ? [...user, { type: "text", text: `JSON SCHEMA\n${JSON.stringify(schema)}` }] : user
  child.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`)

  if (body.stream) {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
  }

  let text = ""
  let result
  let stderr = ""
  child.stderr.on("data", (chunk) => (stderr += chunk))
  for await (const event of eventsOf(child.stdout)) {
    if (event.type === "stream_event") {
      const delta = event.event?.delta
      if (event.event?.type === "content_block_delta" && delta?.type === "text_delta") {
        text += delta.text
        if (body.stream) response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: delta.text } }] })}\n\n`)
      }
    }
    if (event.type === "result") result = event
  }
  const code = await new Promise((resolve) => (child.exitCode === null ? child.on("close", resolve) : resolve(child.exitCode)))
  if (signal.aborted) return

  const failed = !result || result.is_error || code !== 0
  console.log(`${failed ? "✗" : "✓"} ${body.stream ? "stream" : schema ? "json" : "text"} ${warm ? "warm" : "cold"} ${Date.now() - started}ms`)

  if (body.stream) {
    if (failed) response.write(`data: ${JSON.stringify({ error: { message: result?.result || stderr.slice(0, 300) || `claude exited ${code}` } })}\n\n`)
    response.end("data: [DONE]\n\n")
    return
  }
  if (failed) return end(response, 502, { error: { message: result?.result || stderr.slice(0, 300) || `claude exited ${code}` } })

  const reply = schema ? jsonOf(result.result || text) : result.result || text
  if (reply === undefined) return end(response, 502, { error: { message: `no JSON in reply: ${(result.result || text).slice(0, 200)}` } })
  end(response, 200, { choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }] })
}

/**
 * OpenAI message content as Anthropic content blocks: a string or text part becomes a text block, an `image_url` data URL an image block,
 * so a page can show Claude a picture.
 */
function blocksOf(content) {
  if (typeof content === "string") return [{ type: "text", text: content }]
  return content.flatMap((part) => {
    if (part.type === "text") return [{ type: "text", text: part.text }]
    const match = part.type === "image_url" && /^data:(image\/[a-z]+);base64,(.+)$/.exec(part.image_url?.url ?? "")
    return match ? [{ type: "image", source: { type: "base64", media_type: match[1], data: match[2] } }] : []
  })
}

const JSON_RULE = "Reply with one JSON object that matches the JSON SCHEMA in the user message. No prose, no code fence."

/** The first JSON object in `text`, re-serialized, or undefined. */
function jsonOf(text) {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  try {
    return JSON.stringify(JSON.parse(text.slice(start, end + 1)))
  } catch {}
}

function argsOf({ model, system }) {
  return [
    "-p",
    "--model",
    model,
    "--tools",
    "",
    "--setting-sources",
    "",
    // No hidden thinking: a drawing went from 10 s to 2.4 s before its first line, and 14.7 s to 7.8 s in all.
    "--settings",
    '{"alwaysThinkingEnabled":false}',
    "--effort",
    "low",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    ...(system ? ["--system-prompt", system] : []),
  ]
}

/** An idle started process for these args if one is waiting, else a new one; either way the pool is topped up for next time. */
function take(args) {
  const kind = JSON.stringify(args)
  const idle = pool.get(kind) ?? []
  pool.delete(kind)
  pool.set(kind, idle)
  let child = idle.shift()
  while (child && child.exitCode !== null) child = idle.shift()
  const warm = Boolean(child)
  child ??= start(args)
  child.taken = true
  while (idle.length < WARM_PER_KIND) idle.push(start(args))
  for (const [other, processes] of pool) {
    if (pool.size <= MAX_KINDS) break
    processes.forEach((process) => process.kill())
    pool.delete(other)
  }
  return { child, warm }
}

function start(args) {
  const child = spawn("claude", args, {
    cwd: tmpdir(),
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", MAX_THINKING_TOKENS: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  })
  child.on("error", () => {})
  const expiry = setTimeout(() => child.taken || child.kill(), IDLE_MS)
  child.on("close", () => clearTimeout(expiry))
  return child
}

function drainPool() {
  for (const processes of pool.values()) processes.forEach((child) => child.kill())
}
process.on("SIGINT", () => (drainPool(), process.exit()))
process.on("SIGTERM", () => (drainPool(), process.exit()))

async function* eventsOf(stream) {
  let buffer = ""
  for await (const chunk of stream) {
    const lines = (buffer + chunk).split("\n")
    buffer = lines.pop()
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        yield JSON.parse(line)
      } catch {}
    }
  }
}

/** Waits for one of `MAX_RUNNING` slots, so a burst of knob moves does not start a dozen Claude processes at once. */
function slot(signal) {
  if (running < MAX_RUNNING) {
    running++
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const entry = () => {
      running++
      resolve()
    }
    waiting.push(entry)
    signal.addEventListener("abort", () => {
      const at = waiting.indexOf(entry)
      if (at !== -1) waiting.splice(at, 1)
      resolve()
    })
  })
}

function release() {
  running--
  waiting.shift()?.()
}

async function textOf(stream) {
  let text = ""
  for await (const chunk of stream) text += chunk
  return text
}

function end(response, status, json) {
  if (response.headersSent) return response.end()
  response.writeHead(status, json ? { "Content-Type": "application/json" } : {})
  response.end(json ? JSON.stringify(json) : undefined)
}
