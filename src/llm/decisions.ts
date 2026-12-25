import { LOCAL_KEY, localEngine, localModel } from "./engine.ts"

const API_URL = "https://generativelanguage.googleapis.com/v1beta/decisions"

export const KEY_STORAGE = "gemini-api-key"

export const storedGeminiKey = () => (localEngine() ? LOCAL_KEY : localStorage.getItem(KEY_STORAGE)?.trim())

export type Resolution = "low" | "medium" | "high" | "ultra_high"

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mime_type: string; resolution?: Resolution }
  | { type: "audio"; data: string; mime_type: string }
  | { type: "video"; data: string; mime_type: string; resolution?: Exclude<Resolution, "ultra_high"> }

export type Question =
  | { type: "noul"; instructions: string; criteria?: { true_description?: string; false_description?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] }

export type Answer =
  | { type: "noul"; noul: number; confidence: number }
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: "score"; score: number; probabilities: Record<string, number>; legend: Record<string, string>; confidence: number }

export type DecisionResponse = {
  answers: Record<string, Answer>
  usage: {
    total_input_tokens: number
    input_tokens_by_modality: { modality: string; tokens: number }[]
    total_output_tokens: number
    total_tokens: number
  }
}

export type DecisionRequest = {
  model: string
  input: string | ContentBlock[]
  questions: Record<string, Question>
}

export async function createDecisions(apiKey: string, request: DecisionRequest, signal: AbortSignal) {
  if (localEngine()) return judgedDecisions(request, signal)
  const response = await fetch(API_URL, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(request),
  })
  const body = await response.json()

  if (!response.ok)
    throw new Error(`HTTP ${response.status} ${body.error?.code ?? ""} ${body.error?.status ?? ""}: ${body.error?.message ?? JSON.stringify(body)}`)

  return body as DecisionResponse
}

const JUDGE_PROMPT = `You judge a piece of text. The user message has the INPUT, then QUESTIONS, each with an id and its answer format. Answer every question about the INPUT only. Reply with one JSON object that has one field per question id, nothing else.`

const LETTERS = "ABCDEFGHIJ"

type TopLogprob = { token: string; logprob: number }
type TokenLogprob = TopLogprob & { top_logprobs?: TopLogprob[] }

/**
 * Stands in for Gemini Decisions with a chat model on localhost held to a JSON schema.
 * Ollama (`local`) reports token probabilities, so each score and yes/no is answered as one letter and read like Gemini does: the probability of every
 * level, and the score as their expected value. The Claude bridge has no probabilities, so there a score is the model's own 0–100 rating.
 */
async function judgedDecisions({ input, questions }: DecisionRequest, signal: AbortSignal): Promise<DecisionResponse> {
  const lettered = localEngine()!.name === "local"
  const entries = Object.entries(questions)
  const properties = Object.fromEntries(entries.map(([id, question]) => [id, schemaOf(question, lettered)]))
  const schema = { type: "object", properties, required: Object.keys(properties), additionalProperties: false }
  const user = `INPUT\n${textOf(input)}\n\nQUESTIONS\n${entries.map(([id, question]) => `${id}: ${questionLine(question, lettered)}`).join("\n")}`
  const { content, logprobs } = await localJson(user, schema, lettered, signal)
  const raw = JSON.parse(content || "{}") as Record<string, number | string>
  const spreads = lettered ? spreadsOf(logprobs) : {}
  const answers = Object.fromEntries(
    entries.flatMap(([id, question]) =>
      raw[id] === undefined ? [] : [[id, lettered ? letteredAnswer(question, raw[id], spreads[id]) : ratedAnswer(question, raw[id])]],
    ),
  )
  return { answers, usage: { total_input_tokens: 0, input_tokens_by_modality: [], total_output_tokens: 0, total_tokens: 0 } }
}

async function localJson(user: string, schema: Record<string, unknown>, withLogprobs: boolean, signal: AbortSignal) {
  const response = await fetch(localEngine()!.url, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: localModel("judge"),
      temperature: 0,
      ...(withLogprobs ? { logprobs: true, top_logprobs: 10 } : {}),
      messages: [
        { role: "system", content: JUDGE_PROMPT },
        { role: "user", content: user },
      ],
      response_format: { type: "json_schema", json_schema: { name: "answers", strict: true, schema } },
    }),
  })
  if (!response.ok) throw new Error(`local judge ${response.status} ${await response.text()}`)
  const { choices } = await response.json()
  return { content: choices?.[0]?.message?.content as string, logprobs: (choices?.[0]?.logprobs?.content ?? []) as TokenLogprob[] }
}

/** For each question id, the probabilities of the candidates for the first token of its answer, read where the JSON reaches `"id": "`. */
function spreadsOf(tokens: TokenLogprob[]) {
  const spreads: Record<string, Record<string, number>> = {}
  let text = ""
  for (const token of tokens) {
    const id = /"(\w+)"\s*:\s*"$/.exec(text)?.[1]
    if (id && !(id in spreads)) {
      const spread: Record<string, number> = {}
      for (const { token: candidate, logprob } of token.top_logprobs ?? [token]) {
        const key = candidate.trim()
        if (key) spread[key] = (spread[key] ?? 0) + Math.exp(logprob)
      }
      spreads[id] = spread
    }
    text += token.token
  }
  return spreads
}

function schemaOf(question: Question, lettered: boolean) {
  if (question.type === "choice") return { type: "string", enum: Object.keys(question.criteria) }
  if (!lettered) return { type: "integer" }
  return { type: "string", enum: question.type === "score" ? [...LETTERS.slice(0, question.criteria.length)] : ["Y", "N"] }
}

function questionLine(question: Question, lettered: boolean) {
  if (question.type === "choice")
    return `${question.instructions} Answer one option: ${Object.entries(question.criteria)
      .map(([option, meaning]) => `"${option}" = ${meaning}`)
      .join("; ")}.`
  if (question.type === "score") {
    if (lettered) return `${question.instructions} Answer one letter: ${question.criteria.map((level, i) => `${LETTERS[i]} = ${level}`).join("; ")}.`
    const marks = question.criteria.map((level, i) => `${Math.round((i / (question.criteria.length - 1)) * 100)} = ${level}`)
    return `${question.instructions} Answer 0–100 on this scale, anywhere between the marks: ${marks.join("; ")}.`
  }
  const { true_description = "yes", false_description = "no" } = question.criteria ?? {}
  if (lettered) return `${question.instructions} Answer Y or N. Y: ${true_description} N: ${false_description}`
  return `${question.instructions} Answer 0–100, how sure you are that it is yes. Yes: ${true_description} No: ${false_description}`
}

/** An answer from token probabilities: the spread over the options, renormalized, falling back to the picked option alone. */
function letteredAnswer(question: Question, value: number | string, spread: Record<string, number> = {}): Answer {
  const options =
    question.type === "score" ? [...LETTERS.slice(0, question.criteria.length)] : question.type === "noul" ? ["Y", "N"] : Object.keys(question.criteria)
  const mass = options.reduce((sum, option) => sum + (spread[option] ?? 0), 0)
  const probabilities = Object.fromEntries(options.map((option) => [option, mass > 0 ? (spread[option] ?? 0) / mass : option === String(value) ? 1 : 0]))
  const confidence = Math.max(...Object.values(probabilities))
  if (question.type === "score") {
    const score = options.reduce((sum, option, i) => sum + i * probabilities[option], 0)
    const legend = Object.fromEntries(options.map((option, i) => [option, question.criteria[i]]))
    return { type: "score", score, probabilities, legend, confidence }
  }
  if (question.type === "noul") return { type: "noul", noul: probabilities.Y, confidence }
  return { type: "choice", choice: String(value), probabilities, confidence }
}

/** An answer from a 0–100 rating, for engines without token probabilities. */
function ratedAnswer(question: Question, value: number | string): Answer {
  if (question.type === "score") {
    const score = (Math.min(Math.max(Number(value) || 0, 0), 100) / 100) * (question.criteria.length - 1)
    return { type: "score", score, probabilities: {}, legend: {}, confidence: 1 }
  }
  if (question.type === "choice") return { type: "choice", choice: String(value), probabilities: {}, confidence: 1 }
  return { type: "noul", noul: Math.min(Math.max(Number(value) || 0, 0), 100) / 100, confidence: 1 }
}

function textOf(input: string | ContentBlock[]) {
  if (typeof input === "string") return input
  return input.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n")
}
