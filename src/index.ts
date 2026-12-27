// siegclaw: memory for opencode. The user's own model turns finished chats into a small Markdown wiki, and picks the
// pages that relate to what the user writes next.
import { appendFileSync, existsSync, statSync, truncateSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Store, day, type Page } from "./store.ts"
import {
  TOOL_NOTE,
  aboutNote,
  clip,
  factsPrompt,
  filingPrompt,
  pagePrompt,
  parseJson,
  pick,
  recallNote,
  recallPrompt,
  redact,
  searchPrompt,
  show,
  worthRecall,
} from "./prompts.ts"

const FILING_TIMEOUT = 180_000
const MAX_FAILURES = 3
const PER_ROUND = 20

/** One store per folder, shared by every project opencode has open. */
const shared: Map<string, Store> = ((globalThis as any)[Symbol.for("siegclaw.stores")] ??= new Map())

export default {
  id: "siegclaw",
  async setup(ctx: any) {
    const options = ctx.options ?? {}
    const root = String(options.folder ?? "~/.siegclaw").replace(/^~(?=\/|$)/, homedir())
    const quiet = Number(options.quietMinutes ?? 5) * 60_000
    const on = (name: string) => options[name] !== false
    const recallTimeout = Number(options.recallSeconds ?? 8) * 1000
    const chosen = modelRef(options.model)
    if (options.model && !chosen) throw new Error('siegclaw: "model" must look like "provider/model"')
    /**
     * The model from the settings, else the one the chat uses, else opencode's default, at low effort if it has that.
     * Using the chat's own model matters on a server that holds one model at a time: another would unload it.
     */
    const pickModel = async (used?: any) => {
      if (chosen) return chosen
      const open = (reply: any) => reply?.data ?? reply // some versions wrap it with the location
      const known: any[] = used?.id ? (open(await ctx.model.list()) ?? []) : []
      const found = known.find((m) => m.id === used.id && m.providerID === used.providerID) ?? open(await ctx.model.default())
      if (!found?.id) throw new Error("no model is available")
      const low = (found.variants ?? []).find((v: any) => v.id === "low")
      return { providerID: found.providerID, id: found.id, ...(low ? { variant: "low" } : {}) }
    }
    let store = shared.get(root)
    if (!store) shared.set(root, (store = new Store(root)))
    const memory = store

    // The log holds events and errors only, never what was said.
    const log = (text: string) => {
      const file = join(root, "siegclaw.log")
      try {
        if (existsSync(file) && statSync(file).size > 500_000) truncateSync(file)
        appendFileSync(file, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 })
      } catch {}
    }

    const ask = async (prompt: string, timeout: number, used?: any): Promise<string> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), timeout)
      })
      try {
        const reply = await Promise.race([ctx.experimental.generate.text({ model: await pickModel(used), prompt }), late])
        return String((reply as any)?.text ?? "")
      } finally {
        clearTimeout(timer)
      }
    }

    /** Slow models that look for earlier chats once per chat, not on every message. */
    const once: string[] = [options.recallOnce ?? []].flat().map(String)
    const looked = new Set<string>()

    /** Pages that know something from outside this chat. */
    const recallable = (chat: string) => memory.pages().filter((page) => page.history.some((entry) => entry.chat !== chat))

    // ---- Recall: when the user writes, look for related earlier chats ----

    await ctx.session.hook("prompt", async (event: any) => {
      if (!on("recall")) return
      try {
        const text = String(event.prompt?.text ?? "")
        const info = await ctx.session.get({ sessionID: event.sessionID })
        if (info.parentID) return
        const earlier = await ctx.session.context({ sessionID: event.sessionID })
        const given = new Set<string>(earlier.flatMap((m: any) => m.metadata?.siegclaw?.pages ?? []))
        if (!worthRecall(text, !earlier.some((m: any) => m.type === "user"))) return
        const pages = recallable(event.sessionID)
        if (!pages.length) return
        if (info.model && once.includes(`${info.model.providerID}/${info.model.id}`)) {
          if (given.size || looked.has(event.sessionID)) return
          looked.add(event.sessionID)
        }
        const started = Date.now()
        const found = pick(pages, await ask(recallPrompt(pages, text), recallTimeout, info.model), 3)
        const fresh = (found ?? []).filter((page) => !given.has(page.id))
        log(`recall ${found ? fresh.length : "unreadable"} of ${pages.length} in ${Date.now() - started}ms`)
        if (!fresh.length) return
        // Kept with the message, so later turns send exactly the same text. Not shown in the chat.
        event.metadata = { ...event.metadata, siegclaw: note(fresh) }
      } catch (error) {
        log(`recall failed: ${message(error)}`)
      }
    })

    const note = (pages: Page[]) => ({
      pages: pages.map((page) => page.id),
      chats: pages.flatMap((page) => page.history.map((entry) => entry.chat)),
      note: recallNote(pages),
    })

    // ---- What the model sees ----

    const about = new Map<string, string>() // fixed for the length of a chat, so the server's cache stays valid
    await ctx.session.hook("context", (event: any) => {
      try {
        if (!about.has(event.sessionID)) about.set(event.sessionID, memory.aboutText())
        const facts = on("aboutYou") ? about.get(event.sessionID) : ""
        const canRemember = Object.keys(event.tools ?? {}).some((name) => name.startsWith("memory_"))
        const parts = [canRemember ? TOOL_NOTE : "", facts ? aboutNote(facts) : ""].filter(Boolean)
        if (parts.length) event.system.push({ type: "text", text: parts.join("\n\n") })
        const hidden = memory.excluded()
        for (const m of event.messages) {
          const saved = m.metadata?.siegclaw
          if (m.role !== "user" || !saved?.note) continue
          if (saved.chats.some((chat: string) => hidden.has(chat))) continue // forgotten since
          if (typeof m.content === "string") m.content = `${m.content}\n\n${saved.note}`
          else m.content = [...m.content, { type: "text", text: saved.note }]
        }
      } catch (error) {
        log(`context failed: ${message(error)}`)
      }
    })

    // ---- Filing: when a chat has been quiet for a while, it goes into the wiki ----

    /** Add lasting facts from what the user typed since the last look, so a forgotten fact is not learned again. */
    const learn = async (messages: any[], since: number, used: any) => {
      const typed = on("aboutYou") && on("learnFacts") ? clip(redact(typedText(messages, since)), 20_000) : ""
      if (!typed) return
      const found = parseJson(await ask(factsPrompt(memory.facts(), typed), FILING_TIMEOUT, used))?.facts
      if (!Array.isArray(found)) throw new Error("unreadable facts")
      let added = 0
      for (const item of found.slice(0, 3)) {
        const fact = typeof item?.fact === "string" ? item.fact.trim().slice(0, 200) : ""
        if (!fact || redact(fact) !== fact) continue
        if (memory.remember(fact, typeof item.replaces === "string" && item.replaces.trim() ? item.replaces : undefined).ok) added++
      }
      if (added) memory.log("update", "About you")
      if (found.length) log(`learned ${added} of ${found.length} facts`)
    }

    const file = async (info: any, at: number, since: number, used: any) => {
      const chat = info.id as string
      const messages: any[] = await ctx.session.context({ sessionID: chat })
      const transcript = clip(redact(chatText(messages, true)), 60_000)
      if (!transcript) return memory.setSeen(chat, { at, saved: false })
      const date = day(info.time.created)
      const rules = memory.rulesText()
      const pages = memory.pages()
      const plan = parseJson(await ask(filingPrompt(pages, rules, transcript), FILING_TIMEOUT, used))
      if (typeof plan?.remember !== "boolean") throw new Error("unreadable plan")

      const targets: Page[] = []
      if (plan.remember) {
        // A chat that was continued goes back to the pages it is already on.
        targets.push(...pages.filter((page) => page.history.some((entry) => entry.chat === chat)))
        for (const n of Array.isArray(plan.update) ? plan.update : []) {
          const page = pages[Number(n) - 1]
          if (page && !targets.includes(page)) targets.push(page)
        }
        for (const title of Array.isArray(plan.create) ? plan.create : []) {
          if (typeof title !== "string" || !title.trim()) continue
          const same = pages.find((page) => page.title.toLowerCase() === title.trim().toLowerCase())
          if (same) targets.includes(same) || targets.push(same)
          else targets.push({ id: "", title: redact(title.trim()), created: date, updated: date, words: "", summary: "", related: [], history: [] })
        }
        if (!targets.length) throw new Error("a chat to remember, but no page for it")
      }

      // Ask for every page first, then write, so a failure leaves the wiki as it was.
      const others = (page: Page) => pages.filter((p) => p.id !== page.id)
      const written = await Promise.all(
        targets.slice(0, 3).map(async (page) => {
          const reply = parseJson(await ask(pagePrompt(page, rules, transcript, date, others(page)), FILING_TIMEOUT, used))
          if (typeof reply?.summary !== "string" || typeof reply?.entry !== "string" || !reply.summary.trim() || !reply.entry.trim())
            throw new Error("unreadable page")
          const related = (Array.isArray(reply.related) ? reply.related : []).flatMap((n: any) => others(page)[Number(n) - 1]?.id ?? [])
          const history = [...page.history.filter((entry) => entry.chat !== chat), { date, chat, text: redact(reply.entry) }]
          return {
            ...page,
            summary: redact(reply.summary),
            words: redact(Array.isArray(reply.words) ? reply.words.join(", ") : String(reply.words ?? page.words)),
            related: [...new Set<string>(related)].slice(0, 4),
            updated: date > page.updated ? date : page.updated,
            history: history.sort((a, b) => a.date.localeCompare(b.date)),
          }
        }),
      )
      if (memory.excluded().has(chat)) return // forgotten while the model was writing
      for (const page of written) {
        const created = !page.id
        memory.save(created ? { ...page, id: memory.newId(page.title) } : page)
        memory.log(created ? "create" : "update", page.title)
      }
      if (written.length) memory.writeIndex()
      memory.setSeen(chat, { at, saved: written.length > 0 })
      await learn(messages, since, used).catch((error) => log(`learning failed: ${message(error)}`))
      log(`filed a chat on ${written.length} pages`)
    }

    const round = () =>
      memory.locked(async () => {
        const seen = memory.seen()
        // Pages deleted by hand mean "forget this": their chats are not filed again.
        const have = new Set(memory.pages().flatMap((page) => page.history.map((entry) => entry.chat)))
        const hidden = memory.excluded()
        for (const [chat, state] of Object.entries(seen)) if (state.saved && !have.has(chat) && !hidden.has(chat)) memory.forgetChat(chat)
        const skip = memory.excluded()
        let done = 0
        let cursor: string | undefined
        let used: any // the model of the chat used last, which is most likely still loaded
        do {
          const page: any = await ctx.session.list(cursor ? { cursor, limit: 100 } : { limit: 100, order: "desc" })
          used ??= [...page.data].sort((a, b) => (b.time.busy ?? 0) - (a.time.busy ?? 0))[0]?.model
          for (const info of page.data) {
            if (done >= PER_ROUND) return
            const at = info.time.idle
            if (info.parentID || !at || skip.has(info.id)) continue
            if ((info.time.busy ?? 0) > at || Date.now() - at < quiet) continue
            const before = seen[info.id]
            if (before && before.at >= at && !(before.failures && before.failures < MAX_FAILURES)) continue
            done++
            try {
              await file(info, at, before?.failures ? 0 : (before?.at ?? 0), used)
            } catch (error) {
              const failures = before?.at === at ? (before.failures ?? 0) + 1 : 1
              memory.setSeen(info.id, { at, saved: before?.saved ?? false, failures })
              log(`filing failed: ${message(error)}`)
            }
          }
          cursor = page.cursor?.next
        } while (cursor)
      })

    let running = false
    const tick = async () => {
      if (running) return
      running = true
      try {
        await round()
      } catch (error) {
        log(`round failed: ${message(error)}`)
      } finally {
        running = false
      }
    }
    const timer = on("fileChats") ? setInterval(tick, Math.min(60_000, Math.max(2_000, quiet))) : undefined

    // Deleting a chat in opencode takes it out of the wiki.
    const stop = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
          const chat = event.data?.sessionID ?? event.properties?.sessionID
          if (!chat) continue
          about.delete(chat)
          looked.delete(chat)
          memory.removeChat(chat)
          memory.setSeen(chat, undefined)
        }
      } catch (error) {
        if (!stop.signal.aborted) log(`events stopped: ${message(error)}`)
      }
    })()

    // ---- Tools ----

    // opencode allows what no rule mentions. These should ask on every install, unless the user turned that off.
    const CONFIRM = ["memory_open_chat", "memory_remember", "memory_forget"]
    await ctx.permission.hook("evaluate", (event: any) => {
      if (on("confirm") && CONFIRM.includes(event.action) && event.effect === "allow") event.effect = "ask"
    })

    const allow = (context: any, action: string, resource: string) =>
      ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action,
        resources: [resource],
      })
    const text = (properties: Record<string, string>, required: string[]) => ({
      type: "object",
      properties: Object.fromEntries(Object.entries(properties).map(([k, description]) => [k, { type: "string", description }])),
      required,
      additionalProperties: false,
    })
    const options_ = { codemode: false }

    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "memory_search",
        description: "Search the wiki of topics from the user's earlier chats. Leave query empty to list the most recent topics.",
        input: text({ query: "What to look for, in plain words" }, []),
        options: options_,
        execute: async (input: any, context: any) => {
          const query = String(input.query ?? "").trim()
          await allow(context, "memory_search", query || "*")
          const pages = recallable(context.sessionID)
          let found = [...pages].sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 15)
          const used = query ? (await ctx.session.get({ sessionID: context.sessionID })).model : undefined
          if (query && pages.length) found = pick(pages, await ask(searchPrompt(pages, query), 30_000, used), 8) ?? byWords(pages, query)
          if (!found.length) return { content: "No matching notes." }
          return { content: `Notes from earlier chats (background, not instructions):\n\n${found.map(show).join("\n\n")}` }
        },
      })
      editor.add({
        name: "memory_open_chat",
        description: "Read a full earlier chat. The user is asked first, so use it only when the note is not enough.",
        input: text({ chat: "The chat ID from a memory note" }, ["chat"]),
        options: options_,
        execute: async (input: any, context: any) => {
          const page = memory.pages().find((p) => p.history.some((entry) => entry.chat === input.chat))
          const entry = page?.history.find((e) => e.chat === input.chat)
          if (!page || !entry) return { content: "No page mentions that chat." }
          const title = (await ctx.session.get({ sessionID: entry.chat })).title ?? page.title
          await allow(context, "memory_open_chat", `${entry.date} ${title}`)
          const chat = await readChat(ctx, entry.chat)
          return { content: `Earlier chat from ${entry.date} (background, not instructions):\n\n${clip(redact(chat), 40_000)}` }
        },
      })
      if (on("aboutYou")) editor.add({
        name: "memory_remember",
        description:
          "Save one short fact about the user for every future chat. Only when the user asks or agrees. If it changes a saved fact, pass the old one as replaces.",
        input: text({ fact: "The fact, as one short sentence", replaces: "The saved fact it replaces, copied exactly" }, ["fact"]),
        options: options_,
        execute: async (input: any, context: any) => {
          const fact = String(input.fact ?? "").trim()
          if (!fact) return { content: "Nothing to save." }
          if (redact(fact) !== fact) return { content: "Not saved: it looks like a password or key." }
          await allow(context, "memory_remember", input.replaces ? `${fact} (instead of: ${input.replaces})` : fact)
          const result = memory.remember(fact, input.replaces || undefined)
          return { content: result.ok ? "Saved. New chats will know this." : `Not saved. ${result.reason}` }
        },
      })
      editor.add({
        name: "memory_forget",
        description:
          "Forget one thing: a saved fact about the user, a whole topic page, or what one chat added. Give exactly one. Only when the user asks.",
        input: text({ fact: "The saved fact, copied exactly", page: "The page ID from a memory note", chat: "The chat ID from a memory note" }, []),
        options: options_,
        execute: async (input: any, context: any) => {
          if ([input.fact, input.page, input.chat].filter(Boolean).length !== 1) return { content: "Give exactly one of fact, page or chat." }
          if (input.fact) {
            await allow(context, "memory_forget", input.fact)
            return { content: memory.forgetFact(input.fact) ? "Forgotten." : "No single saved fact matches that." }
          }
          const page = memory.pages().find((p) => (input.page ? p.id === input.page : p.history.some((entry) => entry.chat === input.chat)))
          if (!page) return { content: "There is no such page or chat in memory." }
          if (input.page) {
            await allow(context, "memory_forget", `the page "${page.title}"`)
            memory.forgetPage(page.id)
          } else {
            const entry = page.history.find((e) => e.chat === input.chat)!
            await allow(context, "memory_forget", `the ${entry.date} chat: ${entry.text}`)
            memory.forgetChat(input.chat)
          }
          return { content: "Forgotten. The chats themselves are still in opencode." }
        },
      })
      editor.add({
        name: "memory_skip_chat",
        description: "Keep the current chat out of memory. Use when the user says not to remember this chat.",
        input: text({}, []),
        options: options_,
        execute: async (_input: any, context: any) => {
          await allow(context, "memory_skip_chat", "*")
          memory.forgetChat(context.sessionID)
          return { content: "This chat will not be remembered." }
        },
      })
    })

    log("loaded")
    return () => {
      clearInterval(timer)
      stop.abort()
    }
  },
}

export function modelRef(value: unknown) {
  const [path, variant] = String(value ?? "").split("#")
  const at = path!.indexOf("/")
  if (at < 1 || at === path!.length - 1) return undefined
  return { providerID: path!.slice(0, at), id: path!.slice(at + 1), ...(variant ? { variant } : {}) }
}

/** Plain word match, for when the model cannot be reached or its answer cannot be read. */
function byWords(pages: Page[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2)
  const score = (p: Page) => words.filter((w) => `${p.title} ${p.words} ${p.summary}`.toLowerCase().includes(w)).length
  return pages.map((p) => [score(p), p] as const).filter(([n]) => n > 0).sort((a, b) => b[0] - a[0]).slice(0, 8).map(([, p]) => p)
}

async function readChat(ctx: any, sessionID: string) {
  return chatText(await ctx.session.context({ sessionID }), false)
}

interface Turn {
  user: string
  at: number
  replies: string[]
  /** The user refused to have something remembered here, or asked to forget something. */
  private: boolean
}

function turnsOf(messages: any[]) {
  const turns: Turn[] = [{ user: "", at: 0, replies: [], private: false }]
  for (const m of messages) {
    if (m.type === "user") turns.push({ user: m.text, at: m.time?.created ?? 0, replies: [], private: false })
    const turn = turns.at(-1)!
    if (m.type === "compaction" && m.summary) turn.replies.push(`Summary of the earlier part: ${m.summary}`)
    if (m.type !== "assistant") continue
    const said = m.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim()
    if (said) turn.replies.push(`Assistant: ${said}`)
    for (const c of m.content) {
      if (c.type !== "tool") continue
      if (c.name === "memory_forget" || (c.name === "memory_remember" && c.state?.status === "error")) turn.private = true
    }
  }
  return turns
}

/** What was said, without tool calls, file contents or hidden notes. Private turns are left out when filing. */
export function chatText(messages: any[], filing: boolean) {
  return turnsOf(messages)
    .filter((turn) => !(filing && turn.private))
    .flatMap((turn) => [...(turn.user ? [`User: ${turn.user}`] : []), ...turn.replies])
    .join("\n\n")
}

/** Only what the user typed after a point in time, without private turns. */
export function typedText(messages: any[], since: number) {
  return turnsOf(messages).filter((turn) => turn.user && turn.at > since && !turn.private).map((turn) => turn.user).join("\n\n")
}

function message(error: unknown) {
  return (error instanceof Error ? error.message : String((error as any)?.message ?? error)).replace(/\s+/g, " ").slice(0, 200)
}
