import { spawn, type ChildProcess } from "node:child_process"
import { readdirSync } from "node:fs"
import { resolve } from "node:path"
import { defineConfig, type Plugin } from "vite"

/**
 * Runs `scripts/claude-bridge.mjs` beside the dev server, so claude flight needs no second terminal. The page can ask for it at `/__bridge`:
 * GET says whether it is up, POST starts it if it is not. A bridge that is already running (started by hand) is left alone.
 */
function claudeBridge(): Plugin {
  const port = Number(process.env.CLAUDE_BRIDGE_PORT ?? 7331)
  let child: ChildProcess | undefined
  const isUp = () =>
    fetch(`http://127.0.0.1:${port}/health`).then(
      (response) => response.ok,
      () => false,
    )

  async function start() {
    if (await isUp()) return true
    if (!child || child.exitCode !== null) child = spawn(process.execPath, [resolve(import.meta.dirname, "scripts/claude-bridge.mjs")], { stdio: "inherit" })
    for (let tries = 0; tries < 50; tries++) {
      if (await isUp()) return true
      await new Promise((done) => setTimeout(done, 100))
    }
    return false
  }

  return {
    name: "claude-bridge",
    apply: "serve",
    configureServer(server) {
      void start()
      const stop = () => child?.kill()
      server.httpServer?.on("close", stop)
      process.on("exit", stop)
      server.middlewares.use("/__bridge", async (request, response) => {
        const up = request.method === "POST" ? await start() : await isUp()
        response.setHeader("Content-Type", "application/json")
        response.end(JSON.stringify({ up }))
      })
    },
  }
}

export default defineConfig({
  base: "/spaceship/",
  plugins: [claudeBridge()],
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        ...Object.fromEntries(
          readdirSync(resolve(import.meta.dirname, "extra"))
            .filter((file) => file.endsWith(".html"))
            .map((file) => [`extra/${file.slice(0, -".html".length)}`, resolve(import.meta.dirname, "extra", file)]),
        ),
      },
    },
  },
})
