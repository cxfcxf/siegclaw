import { beforeEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chatText, modelRef, typedText } from "../src/index.ts"
import { clip, parseJson, pick, recallPrompt, redact, worthRecall } from "../src/prompts.ts"
import { ABOUT_LIMIT, Store } from "../src/store.ts"

let store: Store
beforeEach(() => {
  store = new Store(mkdtempSync(join(tmpdir(), "siegclaw-")))
})
const page = (id: string, chats: string[], title = "Leaky faucet", created = "2026-08-14") => ({
  id, title, created, updated: created, words: "tap", summary: "The user fixed a tap. It worked.", related: [] as string[],
  history: chats.map((chat, i) => ({ date: `2026-08-${10 + i}`, chat, text: `Said in ${chat}.` })),
})

test("a page survives being written and read back", () => {
  store.save(page("trip", ["ses_t"], "京都旅行", "2026-01-02"))
  const tap = { ...page("faucet", ["ses_a", "ses_b"], "Leaky\nfaucet: fixed"), related: ["trip", "gone", "faucet"], summary: "One.\n\n## History\nTwo." }
  store.save(tap)
  expect(store.pages().map((p) => p.id)).toEqual(["trip", "faucet"])
  const read = store.page("faucet")!
  expect(read.title).toBe("Leaky faucet: fixed")
  expect(read.related).toEqual(["trip"])
  expect(read.history.map((e) => e.chat)).toEqual(["ses_a", "ses_b"])
  expect(read.summary).toBe("One.\n\nHistory\nTwo.")
  expect(statSync(join(store.topics, "faucet.md")).mode & 0o777).toBe(0o600)
})
test("sees edits and deletions made by hand, and ignores other files", () => {
  store.save(page("faucet", ["ses_a"]))
  const file = join(store.topics, "faucet.md")
  writeFileSync(file, readFileSync(file, "utf8").replace("It worked.", "Edited by hand, and longer."))
  expect(store.page("faucet")!.summary).toContain("Edited by hand")
  rmSync(file)
  writeFileSync(join(store.topics, "note.md"), "just text")
  expect(store.pages()).toEqual([])
})
test("new pages never overwrite old ones", () => {
  store.save(page(store.newId("Leaky faucet"), ["ses_a"]))
  expect(store.newId("Leaky faucet")).toBe("leaky-faucet-2")
  expect(store.newId("../../etc")).toBe("etc")
})
test("forgetting a chat leaves nothing it said, and keeps the rest", () => {
  store.save({ ...page("faucet", ["ses_a", "ses_b"]), summary: "Repeats what ses_a said.", words: "from a" })
  store.save(page("only", ["ses_a"], "Only a"))
  store.forgetChat("ses_a")
  expect(store.pages().map((p) => p.id)).toEqual(["faucet"])
  const text = readFileSync(join(store.topics, "faucet.md"), "utf8")
  expect(text).not.toContain("ses_a")
  expect(text).not.toContain("from a")
  expect(store.page("faucet")!.summary).toBe("Said in ses_b.")
  expect(new Store(store.root).excluded().has("ses_a")).toBe(true)
  expect(readFileSync(join(store.root, "wiki/index.md"), "utf8")).not.toContain("Only a")
})
test("forgetting a page keeps its chats from bringing it back", () => {
  store.save(page("faucet", ["ses_a", "ses_b"]))
  expect(store.forgetPage("faucet")).toBe(true)
  expect(store.pages()).toEqual([])
  expect([...store.excluded()]).toEqual(["ses_a", "ses_b"])
})
test("a forgotten page's title is gone from links and the log", () => {
  store.save(page("knee", ["ses_k"], "Knee pain"))
  store.save({ ...page("run", ["ses_r"], "Running"), related: ["knee"] })
  store.log("create", "Knee pain")
  store.log("create", "Running")
  store.forgetPage("knee")
  expect(readFileSync(join(store.topics, "run.md"), "utf8")).not.toContain("Knee")
  const log = readFileSync(join(store.root, "wiki/log.md"), "utf8")
  expect(log).not.toContain("Knee")
  expect(log).toContain("create | Running")
})
test("the user's own rules are kept", () => {
  writeFileSync(store.rules, "Never file work chats.")
  expect(new Store(store.root).rulesText()).toBe("Never file work chats.")
})
test("facts: add once, replace, forget, refuse unclear matches", () => {
  expect(store.aboutText()).toBe("")
  store.remember("Prefers short answers")
  store.remember("Prefers short answers")
  store.remember("Prefers tea")
  expect(store.remember("Prefers coffee", "Prefers").ok).toBe(false)
  expect(store.remember("Prefers coffee", "prefers tea").ok).toBe(true)
  expect(store.facts()).toEqual(["Prefers short answers", "Prefers coffee"])
  expect(store.forgetFact("Prefers")).toBe(false)
  expect(store.forgetFact("coffee")).toBe(true)
  expect(store.facts()).toEqual(["Prefers short answers"])
})
test("the page about you cannot grow past its limit", () => {
  let last = true
  for (let i = 0; i < 100 && last; i++) last = store.remember(`Fact ${i} ${"x".repeat(80)}`).ok
  expect(last).toBe(false)
  expect(store.aboutText().length).toBeLessThanOrEqual(ABOUT_LIMIT)
})
test("only one summarizer runs at a time, and the lock is released after an error", async () => {
  let inner: unknown = "unset"
  await store.locked(async () => { inner = await store.locked(async () => 1) })
  expect(inner).toBeUndefined()
  await store.locked(async () => { throw new Error("x") }).catch(() => {})
  expect(await store.locked(async () => 2)).toBe(2)
})
test("reads the model's picks and survives bad ones", () => {
  store.save(page("a", ["ses_a"])); store.save(page("b", ["ses_b"], "B", "2026-09-01"))
  const pages = store.pages()
  expect(pick(pages, '<think>{"related":[1]}</think> ```json\n{"related":[2, 2, 9, "1"]}\n```', 3)!.map((p) => p.id)).toEqual(["b", "a"])
  expect(pick(pages, "no idea", 3)).toBeUndefined()
  expect(parseJson("{broken")).toBeUndefined()
  expect(recallPrompt(pages, "hi").indexOf("1. Leaky faucet")).toBeLessThan(recallPrompt(pages, "hi").indexOf("<message>"))
})
test("removes secrets, keeps ordinary text", () => {
  expect(redact("my password is hunter22 ok")).toBe("my password is [removed] ok")
  expect(redact("key sk-abcdefghijklmnopqrstuvwx")).toBe("key [removed]")
  expect(redact("The token economy and secret gardens")).toBe("The token economy and secret gardens")
})
test("small helpers", () => {
  expect(worthRecall("ok thanks", false)).toBe(false)
  expect(worthRecall("昨天股票市场表现怎么样", false)).toBe(true)
  expect(clip("a".repeat(100), 20)).toContain("left out")
  expect(modelRef("home/org/model#low")).toEqual({ providerID: "home", id: "org/model", variant: "low" })
  expect(modelRef("nothing")).toBeUndefined()
})
test("refused and forgotten things are not filed", () => {
  const user = (text: string) => ({ type: "user", text })
  const reply = (text: string, name?: string, status = "completed") => ({
    type: "assistant", content: [...(name ? [{ type: "tool", name, state: { status } }] : []), { type: "text", text }],
  })
  const chat = [user("Plan a trip"), reply("Sure"), user("Remember I like X"), reply("", "memory_remember", "error"), user("Forget Y"), reply("Done", "memory_forget"), user("Remember Z"), reply("Saved", "memory_remember")]
  expect(chatText(chat, true)).toBe("User: Plan a trip\n\nAssistant: Sure\n\nUser: Remember Z\n\nAssistant: Saved")
  expect(chatText(chat, false)).toContain("Forget Y")
  expect(typedText(chat.map((m, i) => ({ ...m, time: { created: i + 1 } })), 0)).toBe("Plan a trip\n\nRemember Z")
  expect(typedText(chat.map((m, i) => ({ ...m, time: { created: i + 1 } })), 1)).toBe("Remember Z")
})
