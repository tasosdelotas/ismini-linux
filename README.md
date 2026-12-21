<p align="center">
  <img src="web/ismini-avatar.png" alt="ismini" width="96" height="96">
</p>
<p align="center">
  <img src="web/2.jpeg" alt="ismini in action" width="540" style="border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.4);">
</p>

<h1 align="center">ismini</h1>
<p align="center">
  <strong>Your personal AI agent, running 100% locally on your Linux PC.</strong><br>
  <em>v25.0.0 — Clean title bar (no icon, ISMINI label), Edge crash fix for AMD GPUs, automatic weather greeting, two nudges (5 & 10 min), auto-sizing window (85% of screen, 16:9 aspect ratio)</em>
</p>

ismini is a standalone, zero-dependency AI agent that runs entirely on your own machine. It has its own built-in llama.cpp backend (Vulkan GPU + CPU), its own bundled Node.js runtime, its own Model Manager, its own memory, its own voice. No cloud. No accounts. No external dependencies. No other apps.

Just download, run, pick a model, and start chatting.

## 🧠 The New Era of "Memory Forever"

Every other AI assistant forgets you the moment you close the chat. ismini doesn't.

**One file. One system. Forever.**

All of ismini's memory lives in a single human-readable file: `~/ismini/memory/archive.jsonl`. No databases. No hidden state. No fragmentation. Just one append-only archive that grows with every conversation.

- **She remembers your name** — after a clean install, after a reinstall, after a year.
- **She remembers your family** — your wife, your daughters, your granddaughters, your dog.
- **She remembers your life** — where you live, what you ride, what you play, what you love.
- **She remembers silently** — no "I've saved that!" announcements. Friends don't narrate their memory. They just have it.
- **She remembers forever** — the archive is append-only. Nothing is lost. Nothing is overwritten. Every fact you share becomes part of her permanent memory.

This is not a feature. This is a promise.

## ✨ What makes ismini different

- **Truly standalone** — ismini bundles everything it needs: Node.js runtime, llama.cpp inference engine, Web UI, agent brain, model manager. One download, one `install.sh`, done.
- **Zero dependencies** — no npm packages, no pip, no docker, no external servers. The entire app relies on Node.js built-in modules.
- **Newcomer friendly** — smart defaults, a beautiful UI, and a Model Manager that makes downloading your first 4 GB model as easy as installing a mobile app.
- **Privacy first** — your chats, memories, and models never leave your PC. The web server binds to `127.0.0.1` only.
- **Fast** — single prediction slot, unified KV cache, no hidden "thinking" overhead. ismini responds before your finger leaves Enter.

## 🚀 What it can do

- 📦 **One-click install** — Download the `.AppImage`, double-click it, done. No extracting, no hunting for `install.sh`.
- 💬 **Chat in your browser** — A beautiful, responsive Web UI with streaming text and markdown support.
- 🤖 **Model Manager** — Download official GGUF models directly from HuggingFace with pause/resume/cancel. Every model shows its size and description. ismini also **detects and uses models from LM Studio** — if you already have models there, ismini finds them and lets you use them.
- 🔁 **Switch models on the fly** — Change models mid-conversation without restarting.
- 📄 **File Operations** — Read, write, edit, and delete files (with strict sandboxing).
- ⚙️ **Shell Access** — Run shell commands securely (with optional `sudo` and a dangerous-command blocklist).
- 🔎 **Web Browsing** — Search the web (DuckDuckGo) and fetch/read pages.
- 🧠 **Persistent Memory** — ismini remembers facts, preferences, and context across sessions.
- 👤 **User Profile** — ismini knows your name, setup, family, and habits. Always in context, never re-asked. Saved silently to archive.jsonl — one file, forever.
- 🗂️ **One continuous conversation** — No more session management. ismini is one continuous relationship with you. Click "New chat" for a fresh start — she still remembers everything.
- 🔍 **Recall** — ismini can search all past conversations on her own. Ask *"what did we decide last time?"* and it finds it.
- 💬 **The nudge** — If you go quiet mid-conversation, ismini taps your shoulder twice — once after 5 minutes, again after 10. A friend checks in.
- 🖼️ **Vision Support** — Attach images for analysis (requires a Vision-Language Model).
- 🎙️ **Voice** — Dictation (STT), Text-to-Speech (TTS), and a continuous "Live Chat" mode.
- 🎛️ **Context length in the top bar** — click the `ctx` chip to set it (8k → 256k). Defaults to 32k so real work fits; lower it if your PC has less RAM. Simple, visible, yours.

> **Tip for marathon jobs** (auditing a whole codebase, reviewing many big files): keep the `ctx` chip modest — 32k–64k is usually plenty. A near-full window makes every turn slower, and when it does stay full for a while, ismini will automatically start fresh with her notes (see Fresh-Start compaction above) so long jobs keep moving instead of stalling.
- 🧰 **Skill Shelf** — ismini remembers how she fixed things. One file per skill, confirm-before-save, auto-checks the shelf before re-deriving a fix.
- 🎨 **Beautiful Themes** — Papyrus, Stars, or Marble.
- 🏛️ **Greek Meander** — A classic thunder-pattern frames the interface.
- 🏛️ **The Golden Temple intro** — ismini opens with her own night-Acropolis scene while your model loads; when she's ready, it fades away and you're in. The wait becomes the welcome.
- 🌅 **Fresh-Start compaction** — on long jobs that fill the context window, ismini quietly writes a checkpoint of what she knows, keeps the old chat safely archived, and starts fresh with her notes so she stays fast. Nothing is lost; she just tells you she's starting fresh.

## 📦 What you need

- A Linux computer (Ubuntu, Mint, Fedora, Arch, etc.).
- A modern browser — **Microsoft Edge** is recommended (best Text-to-Speech voices), with **Google Chrome** as the alternative. ismini picks one automatically.
- *(Optional)* A GPU with Vulkan support for fast inference. If no GPU is found, ismini gracefully falls back to your CPU.

**That's it.** No Node.js to install, no npm, no pip, no docker. ismini brings its own runtime.

## ⚡ Setup (1 minute)

1. Download **`ismini-vX.Y.Z-linux-x64.AppImage`** from the [latest release](https://github.com/tasosdelotas/ismini-linux/releases/latest).
2. **Double-click it.** Wait for the “✓ Ismini is Installed” message.
3. Done! An ismini icon appears on your desktop and in your app menu — click it to start chatting.

You can delete the `.AppImage` file afterwards; it was only the installer.

<details>
<summary><b>Prefer the classic way?</b> (extract + install.sh)</summary>

1. Download the **`ismini-vX.Y.Z-linux-x64.zip`** from the [latest release](https://github.com/tasosdelotas/ismini-linux/releases/latest).
2. Extract the zip file.
3. Double-click `install.sh` (or run `./install.sh` in a terminal).
4. Done! An ismini icon appears on your desktop and in your app menu.

</details>

## 🎮 Using it

1. Click the ismini desktop icon.
2. Your browser opens to `http://127.0.0.1:8787`.
3. Click **🤖 Models** in the header.
4. Pick a model (e.g. Qwen2.5-7B-Instruct) and click **Download**.
5. Once downloaded, ismini auto-starts the backend. Type "hi" and start working!

### Useful Buttons

| Button | What it does |
|---|---|
| 🤖 Models | Opens the Model Manager to download AI models |
| ❓ Help | Opens the Help & Shortcuts modal |
| sudo: ON/OFF | Toggles privileged command execution |
| 📄 / 📁 | Opens a native file/folder picker |
| 🖼️ | Attach an image for the AI to analyze |
| ⏸ Pause | Abort the AI mid-generation |
| 🎙 Mic | Toggle voice dictation |
| 🔊 TTS | Toggle Text-to-Speech |
| Live | Continuous voice-conversation mode |
| **N,NNN ctx** | Click to set context length (8k → 256k) |
| ✕ | Close ismini (saves conversation, stops server, exits) |

### Keyboard shortcuts

| Keys | Action |
|---|---|
| `Enter` | Send the message |
| `Shift + Enter` | Add a new line |
| `Escape` | Close an open window |

## 🧠 Memory & Profile

- **Profile:** ismini knows who you are — your name, place, PC, family, habits, and ongoing needs — from archive.jsonl — one file, forever. It's always in context, so she never re-asks. Tell her something new and she updates it for you.
- **Memory:** Ask ismini to "remember this" and it saves the fact to archive.jsonl for future conversations.
- **One continuous conversation:** No more session management. ismini is one continuous relationship with you. Click "New chat" when you want a fresh start — she still remembers everything about you.
- **Recall:** ismini searches all past conversations on its own. *"What did we decide last time about X?"*

## 🔄 Uninstall & Upgrade

- **Uninstall from the Web UI (easiest):** Open **⚙️ Settings** and use the buttons at the bottom — **Uninstall (keep my data)** or **Uninstall everything**. Each asks for confirmation, then shows a goodbye screen. No terminal needed.
- **Uninstall (full, from a terminal):** Run `./uninstall.sh`. Stops the server and its model process, removes the app, desktop icons, and **all your data** (memory, models, settings). Cannot be undone. Back up first if needed!
- **Uninstall (keep your data, from a terminal):** Run `./uninstall-preserve.sh`. Removes the app code and desktop shortcuts but **keeps** your memory, models, and settings in `~/ismini`. Reinstall later and pick up right where you left off.

  In every case ismini also stops its own bundled model process (`llama-server`), so nothing keeps running in the background after you go.
- **Upgrade:** Download the new release, run its `install.sh`. Replaces `config.json` and `system-prompt.md` with the new defaults (your old config is backed up to `config.json.bak`). Preserves your memory and skills.

## 🛡️ Privacy & Security

- **100% Local:** Your chats, memories, and models never leave your PC.
- **Sandboxed Tools:** File operations restricted to your home directory. Sensitive paths blocked.
- **sudo is OFF by default** — and stays off until *you* turn it on, per command. There's also a dangerous-command blocklist in front of the shell.
- **Network Isolation:** Binds to `127.0.0.1` only.
- **Confirmation Prompts:** Destructive actions require explicit approval.

## 🛠️ Under the Hood

- **Backend:** `llama-backend.js` manages the built-in `llama-server` (Vulkan + CPU).
- **Agent:** `agent.js` runs the ReAct loop, streams tokens, parses tool calls, enforces context limits.
- **Personality:** `system-prompt.md` — ismini's character. Updated with every release.
- **Your profile:** archive.jsonl — who you are. One file, forever.
- **Web UI:** `web.js` — zero-dependency Node.js HTTP server with SSE streaming.
- **Zero npm packages:** Only Node.js built-in modules.
- **Bundled Node.js:** `node/bin/node` — no system Node needed.
- **Bundled llama.cpp:** `llama-cpp/llama-server` + all `.so` libs (build 12577).

## 👤 Author & License

Developed with ❤️ by Tasos Delotas

**Totally free of charge under the MIT License.** No subscriptions, no premium tier, no upsells. Download, install, and she's yours forever.

The bundled Cinzel font is licensed under SIL Open Font License 1.1.
Model weights are subject to their respective HuggingFace licenses.
