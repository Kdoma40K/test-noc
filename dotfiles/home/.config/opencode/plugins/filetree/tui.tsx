/** @jsxImportSource @opentui/solid */
// opencode filetree: a port of the Claude Code filetree mod's core to an
// opencode v2 TUI plugin. It draws the session folder as a tree in the sidebar,
// with git status, live updates, and the files the agent reads and writes lit up.
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { execFile } from "child_process"
import { readdirSync, statSync, watch, type FSWatcher } from "fs"
import path from "path"

type Entry = { name: string; rel: string; dir: boolean; link: boolean }
type Row = Entry & { depth: number }
type Activity = { kind: "read" | "write"; running: boolean; seq: number }

const SKIP = new Set([".git"])
const WRITE_TOOLS = new Set(["edit", "write", "patch", "apply_patch", "multiedit"])
const READ_TOOLS = new Set(["read", "list", "glob", "grep"])
const MAX_ROWS = 400
const BRAIN = new Set(["AGENTS.md", "CLAUDE.md", "opencode.json", "cli.json"])

function list(root: string, rel: string, hidden: boolean): Entry[] {
  let names: import("fs").Dirent[]
  try {
    names = readdirSync(path.join(root, rel), { withFileTypes: true })
  } catch {
    return []
  }
  const out: Entry[] = []
  for (const d of names) {
    if (SKIP.has(d.name)) continue
    if (!hidden && d.name.startsWith(".")) continue
    const r = rel ? `${rel}/${d.name}` : d.name
    let dir = d.isDirectory()
    const link = d.isSymbolicLink()
    if (link) {
      try {
        dir = statSync(path.join(root, r)).isDirectory()
      } catch {}
    }
    out.push({ name: d.name, rel: r, dir, link })
  }
  out.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name)))
  return out
}

function git(root: string): Promise<{ status: Map<string, string>; branch: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", root, "status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"],
      { maxBuffer: 8 << 20 },
      (err, stdout) => {
        const status = new Map<string, string>()
        let branch = ""
        if (err) return resolve({ status, branch })
        const parts = stdout.split("\0")
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i]
          if (!p) continue
          if (p.startsWith("## ")) {
            branch = p.slice(3)
            continue
          }
          const xy = p.slice(0, 2)
          const file = p.slice(3)
          if (xy[0] === "R" || xy[0] === "C") i++ // rename: next part is the old path
          const code = xy === "??" ? "?" : (xy[1] !== " " ? xy[1] : xy[0])
          status.set(file, code)
          // mark every parent folder as changed
          let d = path.posix.dirname(file)
          while (d && d !== ".") {
            if (!status.has(d + "/")) status.set(d + "/", "•")
            d = path.posix.dirname(d)
          }
        }
        resolve({ status, branch })
      },
    )
  })
}

// Pull file paths out of a tool call's input.
function toolPaths(name: string, input: any, root: string): string[] {
  if (!input || typeof input !== "object") return []
  const raw: string[] = []
  for (const k of ["path", "filePath", "file_path"]) if (typeof input[k] === "string") raw.push(input[k])
  if (Array.isArray(input.files)) for (const f of input.files) if (typeof f === "string") raw.push(f)
  const patch = input.patchText ?? input.patch
  if (typeof patch === "string") {
    for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) raw.push(m[1].trim())
  }
  const out: string[] = []
  for (const p of raw) {
    const abs = path.isAbsolute(p) ? p : path.join(root, p)
    const rel = path.relative(root, abs)
    if (!rel || rel.startsWith("..")) continue
    out.push(rel.split(path.sep).join("/"))
  }
  return out
}

function FileTree(props: { ctx: any; sessionID: string }) {
  const ctx = props.ctx
  const theme = () => ctx.theme
  const [view, setView] = ctx.storage.store("view", { initial: { open: true, hidden: true } })

  const root = createMemo<string>(
    () => ctx.data.session.get(props.sessionID)?.location?.directory ?? ctx.location?.directory ?? process.cwd(),
  )

  // Bumped by the file watcher; anything reading it re-lists.
  const [tick, setTick] = createSignal(0)
  const [expanded, setExpanded] = createSignal(new Set<string>())
  const [gitState, setGit] = createSignal({ status: new Map<string, string>(), branch: "" })
  const [frame, setFrame] = createSignal(0)

  let timer: ReturnType<typeof setTimeout> | undefined
  const refresh = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      setTick((t) => t + 1)
      git(root()).then(setGit)
    }, 150)
  }

  // Watch only the root, the open folders and .git (one inotify watch each),
  // never the whole tree: a session in ~ would otherwise watch every file.
  const watchers = new Map<string, FSWatcher>()
  let watchedRoot = ""
  const closeAll = () => {
    for (const w of watchers.values()) w.close()
    watchers.clear()
  }
  createMemo(() => {
    const r = root()
    if (r !== watchedRoot) {
      closeAll()
      watchedRoot = r
      git(r).then(setGit)
    }
    const want = new Set(["", ".git", ...expanded()])
    for (const [rel, w] of watchers) if (!want.has(rel)) (w.close(), watchers.delete(rel))
    for (const rel of want) {
      if (watchers.has(rel)) continue
      try {
        const w = watch(path.join(r, rel), (_e, file) => {
          if (rel === ".git" && !/^(HEAD|index)$/.test(String(file ?? ""))) return
          refresh()
        })
        w.on("error", () => {})
        watchers.set(rel, w)
      } catch {}
    }
  })
  onCleanup(() => {
    closeAll()
    clearTimeout(timer)
  })

  // What the agent has touched in this session, newest last.
  const activity = createMemo(() => {
    const r = root()
    const map = new Map<string, Activity>()
    let seq = 0
    const messages = ctx.data.session.message.list(props.sessionID) ?? []
    for (const m of messages) {
      if (m.type !== "assistant") continue
      for (const part of m.content ?? []) {
        if (part.type !== "tool") continue
        const name = String(part.name ?? "")
        const write = WRITE_TOOLS.has(name)
        if (!write && !READ_TOOLS.has(name)) continue
        const running = part.state?.status === "running" || part.state?.status === "pending"
        for (const rel of toolPaths(name, part.state?.input, r)) {
          const prev = map.get(rel)
          map.set(rel, {
            kind: write || prev?.kind === "write" ? "write" : "read",
            running,
            seq: ++seq,
          })
        }
      }
    }
    return map
  })

  const anyRunning = createMemo(() => [...activity().values()].some((a) => a.running))
  const shimmer = setInterval(() => {
    if (anyRunning()) setFrame((f) => (f + 1) % 6)
  }, 140)
  onCleanup(() => clearInterval(shimmer))

  // Open the folders that lead to the file the agent is working on now.
  createMemo(() => {
    const live = [...activity()].filter(([, a]) => a.running).map(([p]) => p)
    if (!live.length) return
    setExpanded((prev) => {
      const next = new Set(prev)
      for (const p of live) {
        let d = path.posix.dirname(p)
        while (d && d !== ".") {
          next.add(d)
          d = path.posix.dirname(d)
        }
      }
      return next
    })
  })

  const rows = createMemo<Row[]>(() => {
    tick()
    const r = root()
    const open = expanded()
    const hidden = view.hidden
    const out: Row[] = []
    const walk = (rel: string, depth: number) => {
      for (const e of list(r, rel, hidden)) {
        if (out.length >= MAX_ROWS) return
        out.push({ ...e, depth })
        if (e.dir && open.has(e.rel)) walk(e.rel, depth + 1)
      }
    }
    walk("", 0)
    return out
  })

  const toggle = (rel: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(rel)) {
        for (const p of [...next]) if (p === rel || p.startsWith(rel + "/")) next.delete(p)
      } else next.add(rel)
      return next
    })

  const copy = (rel: string) => {
    const abs = path.join(root(), rel)
    const child = execFile("wl-copy", [abs], () => {})
    child.on("error", () => {})
    ctx.ui.toast.show({ message: `Copied ${rel}`, variant: "info", duration: 1500 })
  }

  const persist = (fn: (s: any) => void) => setView(fn).catch(() => {})

  const gitColor = (code: string) => {
    const t = theme()
    if (code === "?" || code === "A") return t.hue.green?.[200] ?? t.text.base
    if (code === "D") return t.hue.red?.[200] ?? t.text.base
    if (code === "•") return t.text.muted
    return t.hue.yellow?.[200] ?? t.text.base
  }

  const nameColor = (row: Row) => {
    const t = theme()
    const a = activity().get(row.rel)
    if (a?.running) {
      const shades = [100, 200, 300, 400, 300, 200]
      return t.hue.interactive?.[shades[frame()]] ?? t.text.base
    }
    if (a?.kind === "write") return t.hue.green?.[200] ?? t.text.base
    if (a?.kind === "read") return t.hue.interactive?.[300] ?? t.text.base
    if (row.dir) return t.hue.interactive?.[200] ?? t.text.base
    return t.text.base
  }

  const icon = (row: Row) => {
    if (row.dir) return expanded().has(row.rel) ? "▾ " : "▸ "
    if (BRAIN.has(row.name)) return "✦ "
    return "  "
  }

  const counts = createMemo(() => {
    let reads = 0
    let writes = 0
    for (const a of activity().values()) a.kind === "write" ? writes++ : reads++
    return { reads, writes }
  })

  return (
    <box>
      <box flexDirection="row" gap={1} onMouseDown={() => persist((s) => (s.open = !s.open))}>
        <text fg={theme().text.base}>{view.open ? "▼" : "▶"}</text>
        <text fg={theme().text.base}>
          <b>Files</b>
        </text>
        <Show when={gitState().branch}>
          <text fg={theme().text.muted}>{gitState().branch.split("...")[0]}</text>
        </Show>
      </box>
      <Show when={view.open}>
        <box flexDirection="row" gap={1}>
          <text fg={theme().text.muted}>{path.basename(root())}</text>
          <Show when={counts().reads + counts().writes > 0}>
            <text fg={theme().text.muted}>
              {counts().reads}r {counts().writes}w
            </text>
          </Show>
          <text fg={theme().text.muted} onMouseDown={() => persist((s) => (s.hidden = !s.hidden))}>
            {view.hidden ? "[.]" : "[ ]"}
          </text>
        </box>
        <For each={rows()}>
          {(row) => {
            const code = () => gitState().status.get(row.dir ? row.rel + "/" : row.rel) ?? ""
            return (
              <box
                flexDirection="row"
                onMouseDown={() => (row.dir ? toggle(row.rel) : copy(row.rel))}
              >
                <text fg={theme().text.muted}>{"  ".repeat(row.depth)}</text>
                <text fg={row.dir ? theme().hue.interactive?.[200] : theme().text.muted}>{icon(row)}</text>
                <text fg={nameColor(row)} flexShrink={1} wrapMode="none">
                  {row.name}
                  {row.link ? " →" : ""}
                </text>
                <Show when={code()}>
                  <text fg={gitColor(code())}> {code()}</text>
                </Show>
              </box>
            )
          }}
        </For>
        <Show when={rows().length >= MAX_ROWS}>
          <text fg={theme().text.muted}>… more rows hidden</text>
        </Show>
      </Show>
    </box>
  )
}

export default {
  id: "filetree",
  setup(ctx: any) {
    ctx.ui.slot({
      append: "sidebar.content",
      render: (input: { sessionID: string }) => <FileTree ctx={ctx} sessionID={input.sessionID} />,
    })
  },
}
