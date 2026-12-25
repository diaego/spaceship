export type Engine = "cloud" | "local" | "claude"

export const ENGINE_STORAGE = "engine"

/**
 * Engines other than cloud speak the OpenAI chat format on localhost and need no key: `local` is Ollama, `claude` is
 * `scripts/claude-bridge.mjs`, which runs Claude Code on this machine's subscription. Both allow pages served from localhost.
 * The writer streams every completion; the judge answers the closed questions that Gemini Decisions answers in the cloud.
 * Each model can be overridden in localStorage, e.g. `claude-writer-model` = "sonnet".
 */
const LOCAL_ENGINES = {
  local: {
    url: "http://localhost:11434/v1/chat/completions",
    writer: "spaceship-writer",
    judge: "spaceship-judge",
  },
  claude: { url: "http://localhost:7331/v1/chat/completions", writer: "haiku", judge: "haiku" },
}

/** The key check in each live source passes with this stand-in. */
export const LOCAL_KEY = "local"

/** `?engine=local`, `?engine=claude` or `?engine=cloud` in the address picks the engine and keeps it, so a link can open straight into a flight. */
const linkedEngine = new URLSearchParams(location.search).get("engine")
if (linkedEngine === "local" || linkedEngine === "cloud" || linkedEngine === "claude") localStorage.setItem(ENGINE_STORAGE, linkedEngine)

export const engine = (): Engine => {
  const stored = localStorage.getItem(ENGINE_STORAGE)
  return stored === "local" || stored === "cloud" ? stored : "claude"
}

export const localEngine = () => {
  const current = engine()
  return current === "cloud" ? undefined : { name: current, ...LOCAL_ENGINES[current] }
}

export const localModel = (role: "writer" | "judge") => {
  const current = localEngine()!
  return localStorage.getItem(`${current.name}-${role}-model`)?.trim() || current[role]
}

/**
 * Makes sure the Claude bridge is up: asks the dev server (see `vite.config.ts`) to start it if it is not. Resolves false when it cannot be reached,
 * e.g. on a static build, where the bridge has to be started by hand with `npm run bridge`.
 */
export async function ensureBridge() {
  try {
    const health = await fetch(new URL("health", LOCAL_ENGINES.claude.url.replace("v1/chat/completions", ""))).then(
      (response) => response.ok,
      () => false,
    )
    if (health) return true
    const { up } = await (await fetch("/__bridge", { method: "POST" })).json()
    return Boolean(up)
  } catch {
    return false
  }
}
