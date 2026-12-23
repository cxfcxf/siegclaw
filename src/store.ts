// The wiki on disk: plain Markdown the user can read, edit or delete. The model writes text; this code keeps the structure.
import { randomUUID } from "node:crypto"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** One chat's contribution to a page. */
export interface Entry {
  date: string
  chat: string
  text: string
}

/** A topic page: what is known now, and which chats it came from. */
export interface Page {
  /** File name without .md. It never changes, so links keep working. */
  id: string
  title: string
  created: string
  updated: string
  words: string
  summary: string
  related: string[]
  history: Entry[]
}

/** What happened to a chat the last time it was looked at. `at` is when that chat last went idle. */
export interface Seen {
  at: number
  saved: boolean
  failures?: number
}

export const ABOUT_LIMIT = 3000
const ABOUT_HEADER = "# About you\n\nsiegclaw gives this page to every new chat. Edit it freely.\n\n"

export const DEFAULT_RULES = `# Rules for this wiki

siegclaw follows these rules when it files a chat. Edit them freely.

- One page per lasting topic: a project, plan, problem, interest, person, place or decision. Not one page per chat.
- Prefer updating an existing page to starting a new one that overlaps with it.
- Keep questions that show an interest the user may come back to, such as a market, product, place, hobby or news topic, even
  if the chat was short. A page can start small.
- Skip only real throwaways: greetings, tests, sums, conversions, translations of a phrase, trivia with one fixed answer.
- Keep what the user wanted, why, what was decided, and what is still open. Leave out how the assistant worked.
- When something changed, the page says what is true now. The history keeps what was said before.
- Figures that go out of date, such as prices, need their date.
- Do not state guesses about the user as facts.
- Write in the language the user used.
`

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

export class Store {
  readonly topics: string
  readonly rules: string
  private readonly index: string
  private readonly history: string
  readonly about: string
  private readonly excludedFile: string
  private readonly seenFile: string
  private readonly lockDir: string
  private cache = new Map<string, { mtime: number; page: Page | undefined }>()

  constructor(readonly root: string) {
    const wiki = join(root, "wiki")
    this.topics = join(wiki, "topics")
    this.about = join(wiki, "about-you.md")
    this.rules = join(wiki, "rules.md")
    this.index = join(wiki, "index.md")
    this.history = join(wiki, "log.md")
    this.excludedFile = join(root, "not-remembered.txt")
    this.seenFile = join(root, "seen.json")
    this.lockDir = join(root, ".lock")
    mkdirSync(this.topics, { recursive: true, mode: 0o700 })
    chmodSync(root, 0o700)
    if (!existsSync(this.about)) this.write(this.about, ABOUT_HEADER)
    if (!existsSync(this.rules)) this.write(this.rules, DEFAULT_RULES)
  }

  private write(file: string, text: string) {
    const temp = `${file}.${randomUUID()}.tmp`
    writeFileSync(temp, text, { mode: 0o600 })
    renameSync(temp, file)
  }

  /** Every topic page, oldest first, so new pages go at the end and the model server can reuse its cache. */
  pages(): Page[] {
    const pages: Page[] = []
    const present = new Set<string>()
    for (const name of readdirSync(this.topics)) {
      if (!name.endsWith(".md")) continue
      present.add(name)
      const file = join(this.topics, name)
      const mtime = statSync(file).mtimeMs
      let entry = this.cache.get(name)
      if (!entry || entry.mtime !== mtime) {
        entry = { mtime, page: parsePage(readFileSync(file, "utf8"), name.slice(0, -3)) }
        this.cache.set(name, entry)
      }
      if (entry.page) pages.push(entry.page)
    }
    for (const name of this.cache.keys()) if (!present.has(name)) this.cache.delete(name)
    return pages.sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id))
  }

  page(id: string) {
    return this.pages().find((page) => page.id === id)
  }

  newId(title: string) {
    const base = slug(title)
    let id = base
    for (let n = 2; existsSync(join(this.topics, `${id}.md`)); n++) id = `${base}-${n}`
    return id
  }

  save(page: Page) {
    this.write(join(this.topics, `${page.id}.md`), formatPage(page, this.pages()))
    this.cache.delete(`${page.id}.md`)
  }

  /** The catalog for people. The model gets the same list, built fresh from the pages. */
  writeIndex() {
    const lines = this.pages()
      .sort((a, b) => b.updated.localeCompare(a.updated) || a.title.localeCompare(b.title))
      .map((p) => `- [[topics/${p.id}|${p.title}]] (${p.updated}): ${firstSentence(p.summary)}`)
    this.write(this.index, `# Index\n\n[[about-you|About you]] · [[rules|Rules]] · [[log|Log]]\n\n${lines.join("\n") || "No topics yet."}\n`)
  }

  log(action: string, title: string) {
    if (!existsSync(this.history)) this.write(this.history, "# Log\n")
    appendFileSync(this.history, `\n## [${today()}] ${action} | ${oneLine(title)}\n`)
  }

  rulesText() {
    return (existsSync(this.rules) ? readFileSync(this.rules, "utf8") : DEFAULT_RULES).trim().slice(0, 4000)
  }

  excluded(): Set<string> {
    if (!existsSync(this.excludedFile)) return new Set()
    return new Set(readFileSync(this.excludedFile, "utf8").split("\n").map((line) => line.trim()).filter(Boolean))
  }

  /** Never file this chat again. What it already added stays. */
  private block(chats: string[]) {
    const list = this.excluded()
    for (const chat of chats) list.add(chat)
    this.write(this.excludedFile, [...list].join("\n") + "\n")
  }

  /**
   * Take one chat out of every page. A page built from other chats too is reduced to what those said, because its summary
   * may repeat the chat that has to go.
   */
  removeChat(chat: string): number {
    let changed = 0
    for (const page of this.pages()) {
      const history = page.history.filter((entry) => entry.chat !== chat)
      if (history.length === page.history.length) continue
      changed++
      if (!history.length) this.removeFile(page.id)
      else {
        const summary = history.slice(-5).map((entry) => entry.text).join(" ")
        this.save({ ...page, history, summary, words: "", updated: history.at(-1)!.date })
      }
    }
    if (changed) this.writeIndex()
    return changed
  }

  forgetChat(chat: string) {
    this.block([chat])
    return this.removeChat(chat)
  }

  /** Remove a topic page. Its chats are not filed again, or the page would come back. */
  forgetPage(id: string) {
    const page = this.page(id)
    if (!page) return false
    this.block(page.history.map((entry) => entry.chat))
    this.removeFile(id)
    this.writeIndex()
    return true
  }

  /** Delete a page, and its title from the log and from links on other pages. */
  private removeFile(id: string) {
    const title = this.page(id)?.title
    rmSync(join(this.topics, `${id}.md`), { force: true })
    this.cache.delete(`${id}.md`)
    for (const page of this.pages()) if (page.related.includes(id)) this.save(page)
    if (title && existsSync(this.history)) {
      const kept = readFileSync(this.history, "utf8").split(/\n(?=## )/).filter((entry) => !entry.split("\n")[0]!.endsWith(`| ${title}`))
      this.write(this.history, kept.join("\n"))
    }
  }

  seen(): Record<string, Seen> {
    if (!existsSync(this.seenFile)) return {}
    try {
      return JSON.parse(readFileSync(this.seenFile, "utf8"))
    } catch {
      return {}
    }
  }

  setSeen(chat: string, value: Seen | undefined) {
    const all = this.seen()
    if (value) all[chat] = value
    else delete all[chat]
    this.write(this.seenFile, JSON.stringify(all, null, 1) + "\n")
  }

  facts(): string[] {
    if (!existsSync(this.about)) return []
    return readFileSync(this.about, "utf8").split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2).trim())
  }

  /** The page as given to the model: whatever the user wrote, capped. */
  aboutText(): string {
    if (!existsSync(this.about)) return ""
    return readFileSync(this.about, "utf8").replace(ABOUT_HEADER, "").trim().slice(0, ABOUT_LIMIT)
  }

  remember(fact: string, replaces?: string): { ok: true } | { ok: false; reason: string } {
    const line = `- ${oneLine(fact)}`
    let text = existsSync(this.about) ? readFileSync(this.about, "utf8") : ABOUT_HEADER
    const lines = text.split("\n")
    if (replaces) {
      const at = findFact(lines, replaces)
      if (at < 0) return { ok: false, reason: "No single saved fact matches `replaces`. Copy the old fact exactly as shown in the page." }
      lines[at] = line
      text = lines.join("\n")
    } else {
      if (lines.includes(line)) return { ok: true }
      text = `${text.trimEnd()}\n${text.trimEnd().split("\n").at(-1)?.startsWith("- ") ? "" : "\n"}${line}\n`
    }
    if (text.replace(ABOUT_HEADER, "").trim().length > ABOUT_LIMIT)
      return { ok: false, reason: `The page is full (${ABOUT_LIMIT} characters). Replace or forget an old fact first.` }
    this.write(this.about, text)
    return { ok: true }
  }

  forgetFact(fact: string): boolean {
    if (!existsSync(this.about)) return false
    const lines = readFileSync(this.about, "utf8").split("\n")
    const at = findFact(lines, fact)
    if (at < 0) return false
    lines.splice(at, 1)
    this.write(this.about, lines.join("\n"))
    return true
  }

  /** One summarizer at a time, even when a second opencode process is open. */
  async locked<T>(work: () => Promise<T>): Promise<T | undefined> {
    try {
      mkdirSync(this.lockDir)
    } catch {
      const age = existsSync(this.lockDir) ? Date.now() - statSync(this.lockDir).mtimeMs : 0
      if (age > 15 * 60_000) rmSync(this.lockDir, { recursive: true, force: true })
      return undefined
    }
    try {
      return await work()
    } finally {
      rmSync(this.lockDir, { recursive: true, force: true })
    }
  }
}

/** The line holding this fact: an exact match, else the only line that contains it. */
function findFact(lines: string[], fact: string) {
  const want = oneLine(fact).replace(/^- /, "").toLowerCase()
  if (!want) return -1
  const facts = lines.flatMap((line, i) => (line.startsWith("- ") ? [{ i, text: oneLine(line.slice(2)).toLowerCase() }] : []))
  const exact = facts.find((f) => f.text === want)
  if (exact) return exact.i
  const partial = facts.filter((f) => f.text.includes(want))
  return partial.length === 1 ? partial[0]!.i : -1
}

export function parsePage(text: string, id: string): Page | undefined {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"))
  if (!match) return undefined
  const fields: Record<string, string> = {}
  for (const line of match[1]!.split("\n")) {
    const at = line.indexOf(":")
    if (at > 0) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  if (!fields.title) return undefined
  const [top = "", past = ""] = match[2]!.split(/^## History[ \t]*$/m)
  const relatedLine = /^Related: (.*)$/m.exec(top)?.[1] ?? ""
  return {
    id,
    title: fields.title,
    created: fields.created || fields.updated || "",
    updated: fields.updated || fields.created || "",
    words: fields.words || "",
    summary: top.replace(/^# .*$/m, "").replace(/^Related: .*$/m, "").trim(),
    related: [...relatedLine.matchAll(/\[\[([^\]|]+)/g)].map((m) => m[1]!),
    history: past.split("\n").flatMap((line) => {
      const m = /^- (\d{4}-\d{2}-\d{2}): (.*?) \(chat (\S+)\)\s*$/.exec(line)
      return m ? [{ date: m[1]!, text: m[2]!, chat: m[3]! }] : []
    }),
  }
}

function formatPage(page: Page, all: Page[]) {
  const related = page.related.flatMap((id) => {
    const other = all.find((p) => p.id === id && p.id !== page.id)
    return other ? [`[[${other.id}|${other.title}]]`] : []
  })
  // A summary cannot start a second history section.
  const summary = page.summary.trim().replace(/^(#+ )/gm, "").replace(/^---$/gm, "")
  return `---
title: ${oneLine(page.title)}
created: ${page.created}
updated: ${page.updated}
words: ${oneLine(page.words)}
---

# ${oneLine(page.title)}

${summary}
${related.length ? `\nRelated: ${related.join(", ")}\n` : ""}
## History

${page.history.map((entry) => `- ${entry.date}: ${oneLine(entry.text)} (chat ${entry.chat})`).join("\n")}
`
}

export function firstSentence(text: string) {
  return oneLine(text.split(/(?<=[.!?])\s|(?<=[。！？])/)[0] ?? "").slice(0, 200)
}

export function day(time: number) {
  const d = new Date(time)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

export const today = () => day(Date.now())

function slug(title: string) {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "") || "topic"
}
