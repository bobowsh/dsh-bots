# Bots

[简体中文](README.md) | English · [Guide](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md) · [Changelog](https://github.com/kadaliao/dsh-bots/blob/main/CHANGELOG.en.md)

Grok-style bots inside DeepSeek Harness: a team of AI bots that work together, on your own computer. Each bot has its
own avatar, persona, model, skills, scheduled tasks and memory. You tell the **dispatcher** what you want; it splits
the work, hands it to the right bots, follows up and reports back. Use the panel at your desk, the phone app when you
are out, or hand out work from Feishu, Telegram, Slack or Discord.

![Chat](https://raw.githubusercontent.com/kadaliao/dsh-bots/main/docs/en-chat.png)

## What it does

- **Local interactive artifacts.** Files are the default. Request an interactive calculator or dashboard and try it beside chat, inspect versions and request a revision. No server setup or token required. See [local artifacts](docs/guide.en.md#local-interactive-artifacts).
- **Hire a whole team in one click.** Four templates (one-person company, software squad, content studio, research
  desk) come with personas, skills, apps and scheduled tasks set up; you can also build your own team. Each team has a
  lead, and one dispatcher serves them all.
- **Several things at once.** Each piece of work handed out is a task in a conversation of its own, four at a time by
  default, so a bot's own chat stays free for you. A watchdog checks every 5 minutes: it retries passing errors,
  asks a quiet task for a report and flags the ones that stall. A task that is blocked, fails or stalls goes to
  the bot that handed it out first, and to you only when that does not help; a sub-task's trouble stays with the task
  that opened it. Work still goes out when a model fills in a report status it does not need.
- **A board.** Every request is a card, numbered within its project (`OPC-12`), and a card can wait for others; drag
  one from To do to In progress and work starts.
- **A chat that reads like a chat app.** Reply to any message to open a thread, where the bot sees that message and
  what came before it. Message actions (**Reply** and **Mark read** on final deliveries) sit at the bottom right of each
  message, a report opens its task or the request it is for, a **Latest messages** button jumps back when you scroll up, and structured question reports offer clickable choices
  or an answer of your own, which stays put as new messages arrive.
  Send pictures and reference any file on your computer; the files a bot hands you show as
  cards and preview beside the chat (Markdown fills the preview pane width as you resize it). The panel shows an unread count for each bot’s main chat and a divider at the first unread reply;
  while a bot is working, click its live status row to expand the current turn’s steps and timings in place without opening its Harness session.
- **Memory that builds up.** Four layers of notes (a bot's own, global, squad, project), written after each piece of
  work and tidied every night, all yours to read and edit in the panel.
- **Each bot on its own model.** The models Harness already has, any OpenAI-, Anthropic- or Gemini-compatible
  endpoint, the Codex CLI's sign-in, or Claude Code and the Antigravity CLI running a bot themselves.
- **Connected to the tools you use.** The library has more than twenty apps (GitHub, Stripe, Feishu, Notion,
  Sentry…) and takes any MCP server, with each key entered once for the whole team. Skills come from the ones
  installed in Harness or from GitHub. Label a GitHub issue and the team picks it up; scripts and tools on
  your computer hand out work and follow it through a hook, added on a bot's Connections tab.
- **Usage you can read.** Tokens and estimated cost by bot, model, task and day.
- **Your data on your own computer.** Every place Bots goes online is listed under
  [What it stores and sends](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#what-it-stores-and-sends).

## On your phone

Get the **DSH Bots** app: for iPhone on the [App Store](https://apps.apple.com/app/id6843223617), for Android the APK
on the [releases page](https://github.com/kadaliao/dsh-bots/releases). The phone does what the panel does: chat with
each bot, send pictures, carry on in threads, answer questions and approve tools, and see the board, tasks, memory,
usage and apps.

![The phone app: the bot list, a chat, what waits for you, and the board](https://raw.githubusercontent.com/kadaliao/dsh-bots/main/docs/en-mobile.png)

- **No account to sign up for.** Tap **Try the demo** on the first screen to watch a made-up team at work before
  connecting a computer.
- **It connects straight to your own computer.** Over SSH (the app can make a key that only reaches Bots and opens no
  shell), or over Tailscale by scanning a QR code when both are in the same tailnet. One app holds several computers.
- **Encrypted notifications.** Your phone hears when a bot asks you something, wants a tool approved, a task fails or
  stalls, or a bot answers you. Each notification is encrypted on your computer and only your phone can read it.
- **Files open with a tap.** A file a bot handed you, or a file of your computer referenced in a message, opens in the
  app.

For the ways to connect, reaching it from outside (frp) and the details of notifications, see
[Bots on your phone](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#bots-on-your-phone).

## Hire a whole team in one click

Open the Bots panel (sidebar, or `/bots`), pick a team template and click **Hire this team**:

| Team | Members (lead first) | Scheduled tasks |
| --- | --- | --- |
| **One-person company** | Compass (operations lead), Forge (engineer), Echo (growth), Harbor (customers), Ledger (finance) | Weekday inbox sweep and morning brief, Monday numbers and market pulse, Friday weekly review |
| **Software squad** | Builder, Tester, Review | — |
| **Content studio** | Quill (editor), Scout (research), Pixel (design) | Monday topic planning |
| **Research desk** | Memo (writer), Analyst, Market, Skeptic | — |

![Team templates](https://raw.githubusercontent.com/kadaliao/dsh-bots/main/docs/en-teams.png)

Once a team is hired, one sentence sets it to work:

> **You → Atlas**: We release the new version next week. Organise it.
>
> **Atlas → Compass**: The founder releases the new version next week; plan it with the team.
>
> **Compass → Forge**: Fix the three P1 bugs before release, review your own diff, merge by Wednesday.
>
> **Compass → Echo**: Draft the launch post and three social posts in the founder's voice, by Thursday.
>
> **Compass → Ledger**: For a week after release, check new subscriptions and refunds daily; flag anything odd.
>
> **Forge → Compass**: The three bugs are fixed, tests pass, PR merged.
>
> **Compass → You**: This week: bugs cleared; launch draft for your review tomorrow. Decision needed: do we raise the price?

The **←** at the top left of the Bots navigation goes back to Harness; showing Bots folds Harness's sidebar away on the way in.

Atlas, the dispatcher, hands the work to the one-person company's lead, Compass. Each of Compass's three messages to a
teammate opens a task, the three tasks run at the same time, and Compass answers you once. Bots answer in the
language you write in.

## The board

Every request is a card. **Waiting for you** holds questions, approvals and work that needs your intervention.
When the team finishes a request, the card goes to **To review**. The sidebar counts the results you haven’t opened.
Open a card to see the result (newest first with delivered files and the latest unfolded, collapsible original words, a floating tasks popover with all-level sub-tasks as a list or a tree and Outputs beside History) — or click **Mark read** on the final delivery in chat, or on the card itself without opening it — and it moves to **Done**; **Show progress** at the right of the filters hides the latest report on each card. Cards you mark done yourself go straight to **Done**.

![Board](https://raw.githubusercontent.com/kadaliao/dsh-bots/main/docs/en-board.png)

## Hand out work from a chat app

Add **Feishu / Lark**, **Telegram**, **Slack** or **Discord** under **Apps** and connect it to the dispatcher: what
you send the chat bot goes to the team as if you typed it in the panel, and the result comes back to the chat you
asked in; when a bot needs you to choose, it asks there too, and you reply with a number, away from the computer.
Harness connects out to each of them, so the computer needs no public address, and only the people you
paired can talk to it. The setup steps for each app (Feishu scopes, the Slack manifest) are in the
[guide](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#message-your-team-from-feishu-telegram-slack-or-discord).

## Install

Add the [DSH Plugins](https://github.com/kadaliao/dsh-plugins) index in DeepSeek Harness (**Plugins → Discover → Sources**):

```
https://raw.githubusercontent.com/kadaliao/dsh-plugins/main/marketplace.json
```

then install **Bots**. The Discover tab is part of the experimental **Custom plugin markets** feature; turn it on
under **Plugins → Experimental plugins** if you don't see it. Without Discover, paste the package name
`@kadaliao/dsh-bots` into the plugin manager.

Refresh the page once after installing. When a new version is out, the panel tells you; click **Update**.

## Development: running the tests

Since Node 22, `node --test <dir>` no longer works — Node 24 resolves the directory as a module and fails with
`Error: Cannot find module '...\test'`. Use the scripts:

```
npm test                                    # everything
npm run test:file -- test/memory.test.mjs   # one file
```

Node expands the glob (`test/*.test.mjs`) itself, so the same line works in PowerShell, cmd and bash.

A clean `main` already has a batch of failures on this machine (Windows permission bits, locale wording, path
format, missing external commands…): **judge a regression by the failures newly added, not by the failure
count** — see `docs/baseline-failures.md` for the per-file counts, the categories and the diff usage.

## Documentation

The [guide](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md) covers every feature in full:

- [Teams, leads and the dispatcher](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#hire-a-whole-team-in-one-click)
- [The chat and threads](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#the-chat-reply-to-a-message-to-open-a-thread) · [The board](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#the-board-every-request-as-a-card-filed-under-projects) · [Tasks](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#tasks-delegated-work-in-conversations-of-their-own)
- [Abilities, skills, apps and scheduled tasks](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#built-on-what-harness-already-does) · [Models](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#each-bot-on-its-own-model) · [Memory](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#memory) · [Usage](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#usage)
- [The phone app](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#bots-on-your-phone) · [Feishu, Telegram, Slack, Discord](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#message-your-team-from-feishu-telegram-slack-or-discord) · [GitHub issues](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#hand-work-out-from-github-issues) · [Scripts and other tools](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#hand-work-out-from-scripts-and-other-tools)
- [How it works](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#how-it-works) · [What it stores and sends](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#what-it-stores-and-sends) · [Limits](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#limits)
- [The bots' tools (API.md)](https://github.com/kadaliao/dsh-bots/blob/main/API.md) · [Changelog](https://github.com/kadaliao/dsh-bots/blob/main/CHANGELOG.en.md)

> **Upgrading an existing Windows bot**: **Run commands & code** now also covers `pwsh`. Saved deny lists of existing bots are not rewritten; if you turned that ability off before the upgrade, turn it off again on the bot's Profile → Abilities tab (or deny `pwsh` under Advanced). See [Abilities](https://github.com/kadaliao/dsh-bots/blob/main/docs/guide.en.md#built-on-what-harness-already-does).
