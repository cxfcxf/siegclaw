# siegclaw

Memory for [opencode](https://opencode.ai). It remembers what you talked about and brings it up when it helps, even
months later. Your own model does the work, and everything it remembers is plain Markdown on your computer.

The design follows Andrej Karpathy's
[LLM wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f): no embeddings and no vector database.

## How it works

- **Filing.** When a chat has been quiet for five minutes, the model files it in a small wiki: one page per topic, updated
  as you come back to it, with a dated history. Throwaway chats are skipped.
- **Recall.** When you write something, the model looks at the wiki's index and picks up to three related pages, or none.
  They go along with your message and do not show in the chat.
- **About you.** One short page of facts goes into every new chat. The model adds lasting facts from
  what you type yourself, never from web pages, files or its own replies. You can also say "remember that...".

## Files

```text
~/.siegclaw/
  wiki/
    about-you.md   facts about you, given to every new chat
    rules.md       how to file chats; edit it to change what is kept
    index.md       all topics
    log.md         what was filed and when
    topics/        one page per topic
  not-remembered.txt   chats that must never be filed
  seen.json            which chats have been looked at
  siegclaw.log         errors and timings, never what was said
```

Edit any page by hand. Delete a topic page to forget it. The folder opens as an Obsidian vault.

## In a chat

| Say | What happens | Asks first |
| --- | --- | --- |
| "Remember that I..." | Saves a fact | Yes |
| "What did we say about...?" | Searches the wiki | No |
| "Open that chat" | Reads the full earlier chat | Yes |
| "Forget..." | Removes a fact, a topic, or what one chat added | Yes |
| "Don't remember this chat" | Keeps the chat out for good | No |

Deleting a chat in opencode also takes it out of the wiki.

## Install

Needs opencode 2.5.1 or later.

```bash
opencode plugin add github:cxfcxf/siegclaw
```

That is enough: it uses the model the chat is using, at low effort if the model has that setting. What it reads goes to that
model, so pick a local one if your chats should stay on your own machines.

To change something, use the object form in `~/.config/opencode/opencode.jsonc` and restart opencode:

```jsonc
{
  "plugins": [
    {
      "package": "github:cxfcxf/siegclaw",
      "options": { "model": "provider/model#low", "learnFacts": false },
    },
  ],
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `model` | the chat's own | Files chats and picks pages. Leave it out if your server holds one model at a time: a fixed one would be swapped in for every message |
| `recall` | `true` | Bring up related topics by itself. When off, the agent can still search when asked |
| `recallOnce` | none | Slow models, like `["provider/model"]`, that look for related topics once per chat instead of on every message |
| `fileChats` | `true` | File finished chats into the wiki |
| `aboutYou` | `true` | Give the page about you to every new chat |
| `learnFacts` | `true` | Add to that page by itself. When off, only "remember that..." does |
| `confirm` | `true` | Ask before opening an old chat, saving a fact or forgetting something |
| `quietMinutes` | `5` | How long a chat must be quiet before it is filed |
| `recallSeconds` | `8` | Longest wait for recall before answering without it |
| `folder` | `~/.siegclaw` | Where everything is kept |

What to keep, and in which language or style, is set in `rules.md`, not here.

An agent that denies all tools needs its own `allow` rules for the `memory_` tools. Recall works without them.

To work on the code, copy `package.json` and `src` to another folder and give that path as `package`, so that edits do not
change the copy in use.

## Limits

- Recall adds a short wait to each message, usually a second or two.
- The index goes to the model whole, which works well into the low thousands of topics.
- Common password and key formats are removed before filing, but do not rely on that: say "don't remember this chat".
- Health, money, religion and politics are not added to the page about you by itself, but a topic page can mention them.
- It cannot tell a wrong statement from a right one. Read the pages now and then.

## Tests

opencode can run them, so nothing else needs installing:

```bash
BUN_BE_BUN=1 opencode test
```

## License

[MIT](LICENSE)
