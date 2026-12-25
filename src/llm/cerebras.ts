import { LOCAL_KEY, localEngine, localModel } from "./engine.ts"

const API_URL = "https://api.cerebras.ai/v1/chat/completions"
const MODEL = "gpt-oss-120b"

export const KEY_STORAGE = "cerebras-api-key"

export const storedApiKey = () => (localEngine() ? LOCAL_KEY : localStorage.getItem(KEY_STORAGE)?.trim())

export type CompletionRequest = {
  apiKey: string
  system: string
  user: string
  temperature: number
  maxCompletionTokens: number
  signal: AbortSignal
}

export async function* streamCompletion({ apiKey, system, user, temperature, maxCompletionTokens, signal }: CompletionRequest) {
  const messages = [
    { role: "system", content: system },
    { role: "user", content: user },
  ]
  const local = localEngine()
  const body = local
    ? { model: localModel("writer"), stream: true, temperature, max_tokens: maxCompletionTokens, messages }
    : { model: MODEL, stream: true, reasoning_effort: "low", temperature, max_completion_tokens: maxCompletionTokens, messages }
  const response = await fetch(local ? local.url : API_URL, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  })

  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`)
  if (!response.body) throw new Error("no response body")

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""

  while (true) {
    const { done, value } = await reader.read()
    if (done) return
    buffer += value

    const events = buffer.split("\n")
    buffer = events.pop() ?? ""

    for (const line of events) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : ""
      if (!data || data === "[DONE]") continue
      const content = JSON.parse(data).choices?.[0]?.delta?.content
      if (content) yield content as string
    }
  }
}
