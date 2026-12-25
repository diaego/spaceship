import { KEY_STORAGE as CEREBRAS_KEY_STORAGE } from "../llm/cerebras.ts"
import { KEY_STORAGE as GEMINI_KEY_STORAGE } from "../llm/decisions.ts"
import { engine, ENGINE_STORAGE, ensureBridge } from "../llm/engine.ts"

/** Each key's field in the dialog's form, by name, and where it is kept for reuse. */
const KEY_FIELDS = { cerebras: CEREBRAS_KEY_STORAGE, gemini: GEMINI_KEY_STORAGE }

/**
 * Sim plays simulated sources; flight calls the models. The sources are chosen when the page loads, so switching reloads it in the other mode.
 * Launching always asks for both API keys first, prefilled with the ones kept from last time; the dialog's submit button returns "live".
 */
export function bindModeToggle(toggle: HTMLButtonElement, dialog: HTMLDialogElement, isLive: boolean) {
  const form = dialog.querySelector("form")!
  const inputOf = (name: string) => form.elements.namedItem(name) as HTMLInputElement
  toggle.setAttribute("aria-pressed", `${isLive}`)
  const label = toggle.querySelector("b")!
  label.textContent = isLive ? { local: "local flight", claude: "claude flight", cloud: "flight" }[engine()] : "sim"
  if (isLive && engine() === "claude") {
    label.textContent = "claude flight (starting bridge…)"
    void ensureBridge().then((up) => (label.textContent = up ? "claude flight" : "claude flight (bridge off: run npm run bridge)"))
  }

  toggle.addEventListener("click", () => {
    if (isLive) return reloadAs(false)
    for (const [name, storageKey] of Object.entries(KEY_FIELDS)) inputOf(name).value = localStorage.getItem(storageKey) ?? ""
    dialog.showModal()
  })
  dialog.addEventListener("close", () => {
    const choice = dialog.returnValue
    dialog.returnValue = ""
    if (choice !== "live" && choice !== "local" && choice !== "claude") return
    localStorage.setItem(ENGINE_STORAGE, choice === "live" ? "cloud" : choice)
    for (const [name, storageKey] of Object.entries(KEY_FIELDS)) {
      const key = inputOf(name).value.trim()
      if (key || choice === "live") localStorage.setItem(storageKey, key)
    }
    reloadAs(true)
  })
}

function reloadAs(isLive: boolean) {
  const url = new URL(location.href)
  if (isLive) url.searchParams.set("live", "true")
  else url.searchParams.delete("live")
  location.assign(url)
}
