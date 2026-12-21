// web.js — ismini WebUI: complete server with llama.cpp backend
import http from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, statSync, createReadStream, createWriteStream, accessSync, constants as fsConstants, unlinkSync, readdirSync, rmdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent, killActiveChild } from './agent.js';
import { MemoryManager } from './memory/memory-manager.js';
import { summarizeTurn } from './memory/summarizer.js';
import { MAX_SEND_BODY_BYTES, validateImageAttachment } from './image-input.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const APP_VERSION = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version;

let config;
try {
  config = JSON.parse(readFileSync(join(__dirname, 'config.json'), 'utf8'));
} catch {
  console.error('No config.json found.');
  process.exit(1);
}

let backend = null;

async function getBackend() {
  if (!backend) {
    try {
      const module = await import('./llama-backend.js');
      backend = new module.LlamaBackend(config, { dataDir: DATA_DIR, modelsDir: join(DATA_DIR, 'models') });
      globalThis.__isminiBackend = backend; // exposed for the synchronous 'exit' handler
    } catch (err) {
      console.error('[web] Failed to load llama-backend:', err.message);
    }
  }
  return backend;
}

function parseArgs() {
  const args = process.argv.slice(2);
  let port = Number(process.env.WEB_PORT) || 8787;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      const val = Number(args[++i]);
      if (val < 1 || val > 65535) throw new Error(`Invalid port: ${val}`);
      port = val;
    } else if (/^\d+$/.test(args[i])) {
      const val = Number(args[i]);
      if (val < 1 || val > 65535) throw new Error(`Invalid port: ${val}`);
      port = val;
    }
  }
  return port;
}

const PORT = parseArgs();
const HOST = '127.0.0.1';

class WebUI {
  constructor(broadcast) { this.broadcast = broadcast; }
  showWarning(text) { this.broadcast({ type: 'warn', text: String(text) }); }
  showError(text) { this.broadcast({ type: 'error', text: String(text) }); }
  showModelMessage(text) { this.broadcast({ type: 'model', text: String(text) }); }
  showToolOutput(name, result, args) { this.broadcast({ type: 'tool', name: String(name), result: String(result), args: args && typeof args === 'object' ? args : null }); }
  // Context-usage telemetry for the footer chip ("ctx 3.2k / 8k"). Sent after every
  // model call with the token count of exactly what the model will see.
  showContextUsage(used, total) { this.broadcast({ type: 'contextUsage', used: Number(used) || 0, total: Number(total) || 0 }); }
  _c(color, text) { return text; }
}

const clients = new Set();
const broadcast = (evt) => {
  const payload = `data: ${JSON.stringify(evt)}\n\n`;
  for (const res of clients) {
    try {
      if (res.writableLength > 1024 * 1024) { res.destroy(); clients.delete(res); continue; }
      const ok = res.write(payload);
      if (!ok) res.once('drain', () => {});
    } catch { clients.delete(res); }
  }
};

const AUTO_EXIT = process.env.ISMINI_NO_AUTOEXIT !== '1';
const SHUTDOWN_GRACE_MS = 5000;
let shutdownTimer = null;

function cancelShutdown() {
  if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; console.log('client returned — staying alive'); }
}

let busy = false;
// Set true while an in-app update is running (download + install + relaunch). This
// BLOCKS the auto-exit below from suicide-firing mid-update: if the browser tab
// closes during the ~94 MB download, `clients` empties and the old code would call
// process.exit(0), killing the in-flight download → the browser saw "Failed to fetch".
let updating = false;
let updateProgressState = null; // { step, message } — read by /api/update-progress

function scheduleShutdown(reason) {
  if (!AUTO_EXIT || shutdownTimer || clients.size > 0) return;
  if (busy || updating) return;
  console.log(`last client gone (${reason}) — exiting in ${SHUTDOWN_GRACE_MS / 1000}s`);
  shutdownTimer = setTimeout(async () => {
    shutdownTimer = null;
    if (busy) return;
    console.log('no clients — shutting down');
    const b = await getBackend();
    if (b) await b.stop();
    for (const res of clients) { try { res.end(); } catch {} }
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
}

function resolveDataDir() {
  const candidates = [];
  if (process.env.ISMINI_HOME) candidates.push(process.env.ISMINI_HOME);
  try { candidates.push(join(homedir(), 'ismini')); } catch {}
  candidates.push(__dirname);
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, fsConstants.W_OK);
      return dir;
    } catch {}
  }
  return __dirname;
}

const DATA_DIR = resolveDataDir();

const LOG_FILE = join(DATA_DIR, 'ismini.log');
try {
  const stats = statSync(LOG_FILE);
  if (stats.size > 10 * 1024 * 1024) {
    // Rotate to .old — and remove any STALE .old from a previous rotation first,
    // otherwise the rotated log accumulates forever (one .old per 10 MB, never cleaned).
    try { if (existsSync(LOG_FILE + '.old')) unlinkSync(LOG_FILE + '.old'); } catch {}
    renameSync(LOG_FILE, LOG_FILE + '.old');
  }
} catch {}

const HF_TOKEN_FILE = join(DATA_DIR, 'hf-token');
const CONVERSATION_FILE = join(DATA_DIR, 'current-conversation.json');

function getHfToken() {
  try { return readFileSync(HF_TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}

// ── Conversation persistence ─────────────────────────────────────────────
// Save the current conversation so it survives restarts. No "Sessions" UI —
// just automatic continuity. "New chat" clears it.
function saveCurrentConversation() {
  try {
    const msgs = visibleMessages(agent.messages);
    if (msgs.length === 0) return;
    writeFileSync(CONVERSATION_FILE, JSON.stringify({ messages: msgs, savedAt: Date.now() }, null, 2), { mode: 0o600 });
    console.log(`[conversation] saved ${msgs.length} messages`);
  } catch (err) {
    console.error('[conversation] save failed:', err?.message || err);
  }
}

function loadCurrentConversation() {
  try {
    if (!existsSync(CONVERSATION_FILE)) return false;
    const data = JSON.parse(readFileSync(CONVERSATION_FILE, 'utf8'));
    if (data.messages && data.messages.length > 0) {
      agent.loadMessages(data.messages);
      console.log(`[conversation] loaded ${data.messages.length} messages from previous session`);
      return true;
    }
  } catch (err) {
    console.error('[conversation] load failed:', err?.message || err);
  }
  return false;
}

function clearCurrentConversation() {
  try { if (existsSync(CONVERSATION_FILE)) unlinkSync(CONVERSATION_FILE); } catch {}
}

function hfHeaders() {
  const headers = { 'User-Agent': 'ismini-agent' };
  const token = getHfToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

// Remove a model's subdirectory if it ended up empty after a cancelled/failed download
function cleanupEmptyModelDir(dir) {
  try { if (readdirSync(dir).length === 0) rmdirSync(dir); } catch {}
}

const ui = new WebUI(broadcast);
const memory = new MemoryManager(join(DATA_DIR, 'memory'));

// ── Greeting-day tracking ─────────────────────────────────────────────
// The rich greeting (name + date/time + weather) happens at most ONCE per
// calendar day. The server tracks the day (not the model) so it's reliable.
const STATE_FILE = join(DATA_DIR, 'greeting-state.json');
// Local calendar day (NOT UTC) — the once-per-day greeting must reset at local
// midnight, not at 02:00 in Greece.
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// Human-readable local date + time ("Thursday, December 3, 2026, 16:55") — injected
// INTO the greeting note by the server. The model never runs `date` for the greeting:
// a small model that runs date and then re-reads the profile (the one-fact-one-save
// rule) buries the date result under the newer read and composes the greeting from
// its own weights — the "Friday, June 13, 2025" bug (2026-12-03). The server's clock
// is the single source of truth; there is nothing left to hallucinate.
function nowHuman() {
  const d = new Date();
  const day = d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${day}, ${time}`;
}
function readGreetState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function markGreeted() {
  try { writeFileSync(STATE_FILE, JSON.stringify({ lastGreeted: todayStr() }, null, 2) + '\n', { mode: 0o600 }); } catch {}
}

// ── Proactive recall: grab 1-2 recent non-profile memories for the greeting ──
// Returns a short hint like "[MEMORY HINT] Yesterday you told me about your
// motorbike ride. Mention it naturally in your greeting." or empty string.
function getProactiveHint() {
  try {
    if (!memory) return '';
    const all = memory.getAll(50);
    if (!all.length) return '';
    const today = todayStr();
    // Find memories from PREVIOUS days (not today), importance >= 5, type != 'fact'
    // (facts are already in the profile — we want conversational/emotional memories)
    const candidates = all.filter(e => {
      const day = (e.timestamp || '').split('T')[0];
      return day && day !== today && (e.importance || 0) >= 5;
    });
    if (!candidates.length) return '';
    // Pick the most recent one
    const pick = candidates[candidates.length - 1];
    if (!pick || !pick.content) return '';
    const ago = humanTimeAgo(pick.timestamp);
    // Trim content to ~80 chars for the hint
    const short = pick.content.length > 80 ? pick.content.slice(0, 77) + '...' : pick.content;
    return ` [MEMORY HINT] ${ago} the user shared: "${short}" — mention it naturally in your greeting (one sentence, like a friend who remembers). Do NOT say "I have a memory hint" or announce it — just weave it in.`;
  } catch { return ''; }
}

// Human-friendly time ago: "2 hours ago", "yesterday", "3 days ago", "last week", "2 weeks ago"
function humanTimeAgo(isoStr) {
  if (!isoStr) return 'recently';
  const then = new Date(isoStr);
  const now = new Date();
  const diffMs = now - then;
  const diffMins = Math.floor(diffMs / 60000);
  const diffHrs = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);
  if (diffMins < 60) return diffMins <= 1 ? 'just now' : `${diffMins} minutes ago`;
  if (diffHrs < 24) return diffHrs === 1 ? 'an hour ago' : `${diffHrs} hours ago`;
  if (diffDays === 1) return 'yesterday';
  if (diffDays < 7) return `${diffDays} days ago`;
  if (diffDays < 14) return 'last week';
  if (diffDays < 30) return `${Math.floor(diffDays / 7)} weeks ago`;
  if (diffDays < 60) return 'last month';
  return `${Math.floor(diffDays / 30)} months ago`;
}

// Detect a greeting message (hi/hello/… across a few languages).
const GREET_RE = /^(hi|hiya|hey|hello|yo|howdy|good\s+(morning|afternoon|evening|day)|greetings|salam|salut|ciao|hallo|hej|γεια|γειά|yassas|yá\s?sou|ahlan|مرحبا|你好|안녕|xin\s?chao|olá|ola|bom\s?dia|buenos\s?días|buenas|bonjour|guten\s?tag|merhaba|selam|namaste|sawasdee|konnichiwa|こんにちは|안녕하세요|zdravstvuyte|привет|hei)/i;
function isGreeting(text) {
  const t = (text || '').trim().toLowerCase().replace(/[!.,\s]+$/g, '');
  if (!t) return false;
  // Short greeting words/phrases only (avoid matching long sentences that merely start with "hi")
  if (t.length > 40) return false;
  // If it's really a question or a full sentence, treat it as normal chat, not a bare greeting
  if (/\?/.test(t) || /\b(how|what|who|where|when|why|can|could|do|does|are|is|tell|show|help)\b/.test(t)) return false;
  return GREET_RE.test(t) || /^(hi|hey|hello|yo|howdy|hiya)\b/.test(t);
}
// Does the profile already have a name / location filled in?
// The profile is now stored in archive.jsonl (2026-12-07 — the rigid bullet template was the
// trigger for the edit-mangling bug), so the model may write "- Name: <name>",
// "My name is <name>.", or anything in between. Be tolerant:
//   Name     → a "Name: X" line (any style) OR a first-person "my name is X" sentence.
//   Location → a "Location: X" line OR any recognizable Greek place word — the
//              target user is Greek, and a free-form file may say "i live in
//              <town>, <island>" without the word "Location".
function profileHas(field) {
  const profile = readUserProfile();
  if (!profile) return false;
  const lines = profile.split('\n');
  if (field === 'Name') {
    const nameLine = /^\s*-?\s*name:\s*(\S)/i;
    const myName = /\bmy\s+name\s+is\b/i;
    const usersName = /\bname\s+is\b/i;
    return lines.some(l => nameLine.test(l.trim()) || myName.test(l) || usersName.test(l));
  }
  if (field === 'Location') {
    const locLine = /^\s*-?\s*location:\s*(\S)/i;
    const places = /\b(greece|greece\b|athens|rhodes|afantou|thessaloniki|patras|patra|heraklion|larissa|volos|kos|krete|crete|kyllini|igoumenitsa|korou|korry|chania|retimno|serres|lamia|kalamata|ioannina|jannina|xanthi|komotini|tripoli|sparta|argos|nafplio|volos|mitilini|lesbos|samothraki|sikios|syros|paros|naxos|sifnos|milos|kythira|zakinthos|kefalonia|lefkas|corfu|kerkyra|rodos|kos\b|kalymnos|paxos|lefkada|amaliada|korydallos|igoumenitsa|drama|kavala|alexandroupoli|kilkis|fluina|veria|ptolemaida|kozani|katerini|serres|didymoteicho|oristada|serrai)\b/i;
    return lines.some(l => locLine.test(l.trim()) || places.test(l));
  }
  return false;
}

// Read the user profile from archive.jsonl — always injected into the system prompt.
function readUserProfile() {
  try {
    // Get high-importance facts (importance >= 8) from the archive
    const facts = memory.searchByImportance(8);
    if (facts && facts.length > 0) {
      return facts.map(f => f.content).join('\n');
    }
  } catch {}
  return '';
}





const LEGACY_TOOL_PREFIX = '[NEED ANSWER] Command output below. Summarize it and give a direct text answer — do not call more tools unless the task explicitly requires it.\n\n';

function cleanMessage(m) {
  if (m?.role === 'tool' && typeof m.content === 'string' && m.content.startsWith(LEGACY_TOOL_PREFIX)) {
    return { ...m, content: m.content.slice(LEGACY_TOOL_PREFIX.length) };
  }
  return m;
}

function isDisplayableMessage(m) {
  if (!m || typeof m !== 'object') return false;
  if (!['user', 'assistant', 'tool'].includes(m.role)) return false;
  if (m.internal === true) return false;
  const content = typeof m.content === 'string' ? m.content : '';
  if (m.role === 'user' && (content.startsWith('You called exec above and got the result.') || content.startsWith('[SYSTEM NOTE] The "'))) return false;
  return true;
}

function visibleMessages(messages) {
  return Array.isArray(messages) ? messages.filter(isDisplayableMessage).map(cleanMessage) : [];
}

function getAgentConfig() {
  return { baseUrl: `http://localhost:${config.llamaCpp?.port || 8080}`, apiKey: '' };
}

// The system prompt (ismini's character) lives in system-prompt.md — a plain file
// that is REPLACED on every in-place install / WebUI update, so it always tracks the
// latest release. Users do not customize ismini's character.
function resolveSystemPrompt() {
  try {
    const content = readFileSync(join(__dirname, 'system-prompt.md'), 'utf8').trim();
    if (content) return content;
  } catch {}
  return 'You are a helpful assistant.';
}

const agentConfig = getAgentConfig();
const agent = new Agent({
  baseUrl: agentConfig.baseUrl,
  apiKey: agentConfig.apiKey,
  modelId: '',
  systemPrompt: resolveSystemPrompt(),
  userProfile: readUserProfile(),
  timeoutSeconds: config.agent.timeoutSeconds || 3600,
  contextWindow: config.agent.contextWindow || 8192,
  effectiveContextWindow: config.agent.effectiveContextWindow,
  temperature: config.agent.temperature,
  maxTurns: config.agent.maxTurns,
  maxTokens: config.agent.maxTokens,
  sudo: config.tools?.sudo !== false,
  enabledTools: config.tools?.enabled || ['read', 'write', 'edit', 'exec', 'web_search', 'web_fetch', 'weather', 'memory_add', 'memory_search', 'memory_delete', 'recall', 'skills'],
  memory,
  skillsDir: join(DATA_DIR, 'skills'),
  ui: ui,
  requestConfirmation,
  // After ismini silently saves a personal fact via memory_add, re-read the
  // profile so the model sees the new facts immediately (no restart needed).
  onProfileChanged: () => agent.setUserProfile(readUserProfile()),
  // Fresh-Start compaction (Option B): agent.js detects sustained ≥90% context usage
  // and hands off here to checkpoint + archive + reload. See performFreshStart().
  freshStartHook: (info) => performFreshStart(info),
});

// Load the previous conversation on startup — automatic continuity, no "Sessions" UI.
loadCurrentConversation();

async function detectModel() {
  try {
    const r = await fetch(`http://localhost:${config.llamaCpp?.port || 8080}/v1/models`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    return j?.data?.[0]?.id || null;
  } catch { return null; }
}

async function detectLoadedModel() {
  try {
    const resp = await fetch(`http://localhost:${config.llamaCpp?.port || 8080}/v1/models`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) return null;
    const data = await resp.json();
    const m = (data.data || [])[0];
    if (!m) return null;
    // Context should be what the RUNNING server actually uses (-c), not a stale
    // config value — otherwise the agent budgets for the wrong window and starves
    // or overflows. backend.status().context is the real -c llama-server launched with.
    // Fallback aligns with the backend's own default (32768) — not a stale 8192 that
    // would silently starve every read. The live path below overrides it with the real -c.
    let ctx = config.llamaCpp?.context || 32768;
    let vision = null; // null = unknown → agent uses the neutral "inspect the image" guidance
    try {
      const b = await getBackend();
      const st = b?.status?.();
      if (st) {
        if (Number.isFinite(st.context) && st.context > 0) ctx = st.context;
        // Vision is actually ON only when llama-server was launched with an mmproj.
        vision = st.mmproj ? true : null;
      }
    } catch {}
    return { id: m.id, context: ctx, tools: true, vision };
  } catch { return null; }
}

function applyLoadedModel(agent, det, cfg) {
  const ctx = det?.context || cfg.agent.contextWindow || 8192;
  const cfgMax = cfg.agent.maxTokens || 8192;
  const max = Math.max(256, Math.min(cfgMax, ctx - 1024));
  agent.contextWindow = ctx;
  agent.maxTokens = max;
  agent.loadedModel = det;
  if (det?.id) agent.modelId = det.id;
  if (det) agent.supportsVision = det.vision ?? null;
  // Self-defending: an explicit send-budget cap that is >= the real context would
  // only ever be equal to (or exceed) the window, which is pointless — clear it so
  // the budget tracks the live context. A cap BELOW ctx (slow hardware) still wins.
  if (agent.effectiveContextWindow && agent.effectiveContextWindow >= ctx) agent.effectiveContextWindow = null;
  return { ctx, max };
}

// ── Fresh-Start compaction (Option B, v22) ───────────────────────────────
// Injected into the agent (agent.js only DETECTS sustained ≥90% context usage and
// calls this hook; it never touches session storage). When it fires:
//   1. summarize what the model can still see into a checkpoint notes file in the
//      workspace (her normal scratchpad habit — survives elision, re-readable);
//   2. archive the current session + create a fresh one (old chat stays recall-able);
//   3. reload the agent with ONLY: an internal orientation note (checkpoint path +
//      "continue") + the user's original task + the last 1–2 exchanges — ending in
//      a REAL user message, as llama.cpp's Jinja template requires;
//   4. broadcast 'reset' so the UI clears to a fresh screen.
// Returns true on success (run() then stops the turn); false if anything is wrong
// (agent.js treats that as "continue as normal" — a failed fresh start must never
// kill an otherwise healthy turn).
async function performFreshStart({ used, total }) {
  const oldMessages = visibleMessages(agent.messages);
  if (oldMessages.length < 6) return false; // nothing worth compacting yet

  // 1) Checkpoint summary — the model writes what it can still see (recent history,
  //    its notes files, findings). Tool-free: this is a pure summarization call.
  const ts = Date.now();
  const checkpointFile = join(agent.workspace || process.cwd(), `.ismini-checkpoint-${ts}.md`);
  let checkpointText = '';
  try {
    // The instruction goes in as an INTERNAL system note — _callLM merges internal
    // notes into the system prompt, so it never becomes a stray user message (which
    // would break the "last message must be a user turn" invariant we rebuild below).
    const cpMessages = [...oldMessages, { role: 'system', content: 'You are about to start fresh in a new session because the context window is nearly full. Using ONLY what is currently in your context, write a concise Markdown checkpoint for your future self: (1) the user\'s original task/goal, (2) what you have already done or found (be specific — file paths, commands, decisions), (3) what remains to be done, (4) any notes files you already wrote and their paths. Plain text only, no tool calls.', internal: true }];
    const [window] = await agent._enforceContextWindow(cpMessages.slice(), agent.modelId);
    // The summary call gets its OWN short budget (3 min) — _callLM's default is the
    // full per-step timeout, which would be absurd for a checkpoint that should take
    // seconds. If it times out we fall back to the static note below and still fresh-start.
    const cpSignal = AbortSignal.timeout(180000);
    const resp = await agent._callLM(window, { stream: false, noTools: true, signal: cpSignal });
    checkpointText = String(resp?.choices?.[0]?.message?.content || '').trim();
  } catch (err) {
    console.error(`[fresh-start] checkpoint call failed: ${err?.message || err}`);
  }
  if (!checkpointText) checkpointText = `Checkpoint (summary unavailable — context was ~${Math.round(used / 1024)}k/${Math.round(total / 1024)}k tokens). Continue the user's task from where the previous session left off.`;
  try { writeFileSync(checkpointFile, checkpointText + '\n', 'utf8'); }
  catch (err) { console.error(`[fresh-start] could not write checkpoint: ${err?.message || err}`); return false; }

  // 2) Archive the current session, create a fresh one. The old chat is never
  //    deleted — it stays in the archive and is reachable via recall.

  // 3) Rebuild the agent's message list: orientation note (internal, stripped next
  //    turn) + original task + last exchanges. MUST end with a real user message.
  const nonSystem = oldMessages.filter(m => m.role !== 'system');
  const firstUser = nonSystem.find(m => m.role === 'user');
  let tail = nonSystem.slice(-4);
  while (tail.length && tail[tail.length - 1].role !== 'user') tail.pop(); // Jinja: end on a user turn
  if (!tail.length) tail = [firstUser];
  if (!tail.length) return false; // no real user message at all — refuse, stay as-is

  const orientation = `You just started fresh in a new session because the previous one filled its context window. Nothing was lost — the old conversation is archived and reachable via recall, and your checkpoint notes are saved at: ${checkpointFile}\nContinue the user's task from where it left off. If you need earlier details (file contents, findings), re-read them or use recall — do not guess.`;
  const fresh = [];
  if (firstUser) fresh.push({ role: 'user', content: firstUser.content });
  fresh.push(...tail);
  // De-duplicate: if the original task is also in the tail, keep it only once.
  const deduped = [];
  for (const m of fresh) {
    if (deduped.length && deduped[deduped.length - 1].role === m.role && deduped[deduped.length - 1].content === m.content) continue;
    deduped.push(m);
  }
  agent.loadMessages(deduped);
  agent._push('system', { role: 'system', content: orientation }, { internal: true });

  // 4) Tell the UI. The 'reset' event clears the chat to the empty state; the fresh
  //    session (task + last exchanges) then appears as it is saved by runTurn's
  //    finally block and re-synced on the user's next message.
  broadcast({ type: 'reset', sessionId: null, reason: 'fresh-start' });
  console.log(`[fresh-start] checkpoint → ${checkpointFile} (${checkpointText.length} chars)`);
  refreshCtxChip(); // chip: the fresh session is small again — show the real count
  return true;
}

try {
  const det = await detectLoadedModel();
  if (det) { applyLoadedModel(agent, det, config); console.log(`model → ${det.id}`); }
} catch {}

// Session management removed — archive.jsonl is the single memory system.

// ── Live ctx chip ─────────────────────────────────────────────────────────
// The chip was only updated after a model call (agent.js iteration), so on a
// fresh/switched conversation it sat on the previous session's number — or
// nothing — for the whole conversation. Recompute it whenever the active
// conversation changes (startup, /new, switch, delete, fresh-start) so the
// footer always reflects the session the user is actually in.
async function refreshCtxChip() {
  try {
    const u = await agent.estimateContextUsage();
    if (u && ui && typeof ui.showContextUsage === 'function') ui.showContextUsage(u.used, u.total);
  } catch {}
}
setInterval(refreshCtxChip, 60000).unref(); // slow catch-all: self-corrects any drift

// Periodic conversation save — protects against crashes/power loss.
setInterval(saveCurrentConversation, 30000).unref(); // every 30 seconds

// ── The nudge (ismini's quiet-check) ───────────────────────────────────────
// If the user goes quiet mid-conversation, ismini taps their shoulder TWICE:
// first at 5 minutes, second at 10 minutes (5 min after the first). Rules:
// two nudges per silence, never after a goodbye, only while a tab is open
// and the model is ready.
const NUDGE_IDLE_MS = (Number(config.agent?.nudgeIdleMinutes) || 5) * 60 * 1000;
const NUDGE_SECOND_MS = NUDGE_IDLE_MS * 2; // second nudge at 2x the idle time (10 min)
let lastUserMessageAt = Date.now();
let nudgePending = false;
let nudgeCount = 0; // 0 = no nudge yet, 1 = first nudge sent, 2 = both sent

const GOODBYE_RE = /\b(bye|goodbye|see (you|ya) (later|tomorrow)|good ?night|cya|g2g|im (off|out|going) now|i should go|have to go|got to go|me afw)\b/i;

function conversationIsOpen() {
  const msgs = visibleMessages(agent.messages);
  if (msgs.length < 2) return false; // nothing real happened yet
  const lastUser = [...msgs].reverse().find(m => m.role === 'user');
  if (!lastUser || typeof lastUser.content !== 'string') return false;
  if (GOODBYE_RE.test(lastUser.content)) return false; // user left — a friend doesn't tap after that
  const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant');
  return Boolean(lastAssistant); // mid-conversation: ismini answered and is waiting
}

function maybeNudge() {
  if (busy || nudgePending) return;
  if (nudgeCount >= 2) return; // both nudges already sent
  if (clients.size === 0) return; // no one watching — don't burn tokens into the void
  const elapsed = Date.now() - lastUserMessageAt;
  // First nudge at NUDGE_IDLE_MS, second at NUDGE_SECOND_MS
  if (nudgeCount === 0 && elapsed < NUDGE_IDLE_MS) return;
  if (nudgeCount === 1 && elapsed < NUDGE_SECOND_MS) return;
  if (!conversationIsOpen()) return;
  const b = backend;
  if (!b || b.state !== 'ready') return;
  nudgePending = true;
  nudgeCount++;
  const isSecond = nudgeCount === 2;
  console.log(`[ismini] user has been quiet — nudging (${isSecond ? 'second' : 'first'} time)`);
  const prompt = isSecond
    ? '[NUDGE 2 — your own initiative, not a reply to anything] The user has been quiet for a while now (about 10 minutes). You already nudged them once a few minutes ago. This is your second and final tap: one short, warm line (1-2 sentences max), gentle, zero guilt-tripping. Let them know you are still here, but keep it light — do not ask them to confirm anything or start a new topic. If you have nothing useful to add, just say you are still around.'
    : '[NUDGE — your own initiative, not a reply to anything] The user has gone quiet for a few minutes in the middle of our conversation. Tap their shoulder ONCE: one short, warm line (1-2 sentences max), playful, zero guilt-tripping, ideally tied to what we were just talking about. If you have nothing useful to add, just say you are still here. Do not ask them to confirm anything or start a new topic.';
  runTurn('', prompt)
    .catch(err => console.error('[ismini] nudge turn failed:', err?.message || err))
    .finally(() => { nudgePending = false; });
}

setInterval(maybeNudge, 30 * 1000).unref();

let pendingConfirm = null;
const CONFIRM_TIMEOUT_MS = 120000;

async function requestConfirmation({ tool, detail }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => { if (!settled) { settled = true; pendingConfirm = null; resolve(ok); } };
    // Store the timer so /pause (and session switches) can cancel it and settle
    // the confirmation immediately instead of hanging until the 2-minute timeout.
    const timer = setTimeout(() => finish(false), CONFIRM_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    pendingConfirm = { tool, detail, finish: (ok) => { clearTimeout(timer); finish(ok); } };
    broadcast({ type: 'confirm', tool, detail });
  });
}

async function runTurn(text, greetingNote) {
  busy = true;
  let origStdout = null;
  try {
    const det = await detectLoadedModel();
    const prevId = agent.loadedModel?.id;
    applyLoadedModel(agent, det, config);
    if (det && det.id !== prevId) broadcast({ type: 'modelSwitch', id: det.id });

    origStdout = process.stdout.write;
    process.stdout.write = (chunk, encoding, callback) => {
      const enc = typeof encoding === 'string' ? encoding : 'utf8';
      const cb = typeof encoding === 'function' ? encoding : callback;
      const s = Buffer.isBuffer(chunk) ? chunk.toString(enc) : String(chunk);
      const t = s.trim();
      if (t && !/^─+$/.test(t)) {
        if (!/^\[?(turn|data|ismini|conversation)\]/.test(t) && !/^(model|session|last client|no clients|client returned)/.test(t) && !/^bye!/.test(t)) {
          broadcast({ type: 'token', text: s });
        }
      }
      if (typeof callback === 'function') callback();
      else if (typeof cb === 'function') cb();
      return true;
    };

    let paused = false;
    const turnStart = Date.now();
    try {
      // Pass the day-aware greeting note INTO run() — pushing it as an internal
      // system message here was dead: run()'s first line filters out all internal
      // system messages, so the model never saw the note.
      await agent.run(text, greetingNote);
      console.log(`[turn] ok in ${((Date.now() - turnStart) / 1000).toFixed(1)}s`);

      // ── Memory Forever safety net (background, zero latency) ──
      // Runs AFTER ismini's response. Catches durable facts she MISSED
      // to save via memory_add. She remains the primary memory keeper;
      // this is the silent safety net. Fire-and-forget — never blocks the turn.
      //
      // We pass BOTH the user's message AND ismini's response so the summarizer
      // can extract findings from both sides of the conversation. During long
      // investigations, critical discoveries are often in ismini's responses,
      // not just the user's messages.
      if (!paused) {
        const baseUrl = `http://localhost:${config.llamaCpp?.port || 8080}`;
        
        // Extract ismini's last response from the conversation
        const lastAssistant = [...agent.messages].reverse().find(m => m.role === 'assistant' && m.content);
        const assistantResponse = lastAssistant?.content || '';
        
        // Combine user message + assistant response for extraction
        const combinedText = assistantResponse 
          ? `User: ${text}\n\nIsmini: ${assistantResponse}` 
          : text;
        
        summarizeTurn(combinedText, memory, async (prompt, opts) => {
          // Cheap LLM call for fact extraction — same server, no tools.
          const resp = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messages: [{ role: 'user', content: prompt }],
              stream: false,
              temperature: opts.temperature ?? 0.1,
              max_tokens: opts.maxTokens ?? 400,
            }),
          });
          if (!resp.ok) return '';
          const j = await resp.json();
          return j.choices?.[0]?.message?.content || '';
        }).then(result => {
          if (result.saved > 0) {
            console.log(`[summarizer] saved ${result.saved} fact(s) from turn`);
          }
        }).catch(e => {
          console.error(`[summarizer] error: ${e.message}`);
        });
      }
    } catch (err) {
      if (err.name === 'AbortError') { paused = true; broadcast({ type: 'paused' }); }
      else { console.error(`[turn] FAILED:\n${err?.stack || err}`); broadcast({ type: 'error', text: err?.message || String(err) }); }
    } finally {
      if (origStdout) process.stdout.write = origStdout;
      busy = false;
      if (!paused) broadcast({ type: 'done', messages: visibleMessages(agent.messages).length });
      if (clients.size === 0) scheduleShutdown('turn finished');
    }
  } catch (err) {
    // If something threw before the inner try/finally (e.g. detectLoadedModel),
    // make sure we still clean up.
    if (origStdout) { try { process.stdout.write = origStdout; } catch {} }
    busy = false;
    console.error(`[runTurn] unexpected error: ${err?.stack || err}`);
    broadcast({ type: 'error', text: err?.message || 'Internal error' });
    if (clients.size === 0) scheduleShutdown('turn error');
  }
}

const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' };

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let tooLarge = false;
    req.on('data', (d) => { if (tooLarge) return; size += d.length; if (size > limit) { tooLarge = true; req.destroy(); const error = new Error('request body is too large'); error.statusCode = 413; reject(error); return; } chunks.push(d); });
    req.on('end', () => { if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

function isLocalOrigin(origin) {
  try {
    const url = new URL(origin);
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return (url.protocol === 'http:' || url.protocol === 'https:') && (url.hostname === '127.0.0.1' || url.hostname === 'localhost') && port === String(PORT);
  } catch { return false; }
}

function runPicker(bin, args) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return resolve({ ran: false }); }
    let out = '', errOut = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve({ ran: true, error: 'file picker timed out' }); }, 300000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errOut += d; });
    child.on('error', () => { clearTimeout(timer); resolve({ ran: false }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const path = out.trim().split('\n')[0].trim();
      if (code === 0 && path) return resolve({ ran: true, path });
      if (!/display|cannot open/i.test(errOut)) return resolve({ ran: true, cancelled: true });
      resolve({ ran: false });
    });
  });
}

async function pickNativeFile(mode) {
  // kdialog gets --icon system-file-manager: the default KFileDialog icon is a
  // LIGHT placeholder on dark setups (the "white file manager window" look).
  // The name resolves via the standard freedesktop icon theme on every distro
  // that ships KDE icons; if it's missing, Qt silently falls back — harmless.
  const candidates = mode === 'folder'
    ? [{ bin: 'zenity', args: ['--directory', '--title=Pick a folder for ismini'] }, { bin: 'kdialog', args: ['--getexistingdirectory', '', '--title', 'Pick a folder for ismini', '--icon', 'system-file-manager'] }]
    : mode === 'image'
      // Image attach: kdialog gets an explicit MIME filter — without one, KDE
      // prints "KFileFilter::fromMimeType() called with empty input" on stderr.
      ? [{ bin: 'zenity', args: ['--file-selection', '--title=Pick an image for ismini'] }, { bin: 'kdialog', args: ['--getopenfilename', '', 'image/jpeg;image/png;image/webp;image/gif', '--title', 'Pick an image for ismini', '--icon', 'system-file-manager'] }]
      : [{ bin: 'zenity', args: ['--file-selection', '--title=Pick a file for ismini'] }, { bin: 'kdialog', args: ['--getopenfilename', '', '--title', 'Pick a file for ismini', '--icon', 'system-file-manager'] }];
  for (const c of candidates) { const r = await runPicker(c.bin, c.args); if (r.ran) return r; }
  return { error: 'no native file dialog available' };
}

// Read a picked image and return it as a data URL (the UI reuses the exact same
// setAttachedImage({name, dataUrl}) path as the browser <input> fallback).
function readImageAsDataUrl(path) {
  try {
    const buf = readFileSync(path);
    if (buf.byteLength > 4 * 1024 * 1024) return { error: 'Image too large (max 4 MiB)' };
    const ext = (path.split('.').pop() || '').toLowerCase();
    const mime = { jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[ext];
    if (!mime) return { error: 'Choose JPEG, PNG, WebP, or GIF' };
    return { dataUrl: `data:${mime};base64,${buf.toString('base64')}`, name: path.split('/').pop() };
  } catch {
    return { error: 'Could not read the picked image' };
  }
}

let pickLockPromise = Promise.resolve();

let INDEX_HTML = readFileSync(join(__dirname, 'web', 'index.html'), 'utf8').replaceAll('ISMINI_VERSION', APP_VERSION);
INDEX_HTML = INDEX_HTML.replace(
  /(<style[^>]*>)/i,
  `$1\n.mm-item .mm-size{font-size:11px;color:var(--dim);margin-left:8px;opacity:.7}\nhtml,body{height:100dvh!important;max-height:100dvh!important}`
);

const LIVE_TTS_MODULE = readFileSync(join(__dirname, 'web', 'live-tts.js'), 'utf8');

function cacheFile(path) { try { return readFileSync(path); } catch { return null; } }

const STATIC_ASSETS = {
  meanderFaded: cacheFile(join(__dirname, 'web', 'transpmeander-faded.png')),
  heroImage: cacheFile(join(__dirname, 'web', '2.jpeg')),
  meander: cacheFile(join(__dirname, 'web', 'transpmeander.png')),
  cogito: cacheFile(join(__dirname, 'web', 'Cogito,ergo sum.jpeg')),
  bgJpg: cacheFile(join(__dirname, 'web', 'bg.jpg')),
  transparent: cacheFile(join(__dirname, 'web', 'transparent.png')),
};

const activeDownloads = new Map();

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const fetchSite = req.headers['sec-fetch-site'];
  if ((origin && !isLocalOrigin(origin)) || (!origin && fetchSite === 'cross-site')) return sendJson(res, 403, { error: 'cross-origin requests are not allowed' });

  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { error: 'bad url' }); }

  try {
    cancelShutdown();

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' });
      res.end(INDEX_HTML);
    }
    else if (req.method === 'GET' && url.pathname === '/update-progress') {
      // Small standalone progress page shown in the update window. It polls
      // /api/update-progress; when the new server is up it auto-redirects to /.
      const page = `<!doctype html><html><head><meta charset="utf-8"><title>ismini — updating</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;}
.box{text-align:center}.spin{width:44px;height:44px;border:4px solid rgba(255,255,255,.15);border-top-color:#38bdf8;border-radius:50%;animation:s 1s linear infinite;margin:0 auto 18px}
@keyframes s{to{transform:rotate(360deg)}}h1{font-size:18px;margin:0 0 8px;font-weight:600}p{font-size:14px;color:#94a3b8;margin:0}
.err{color:#fca5a5}a{color:#38bdf8}</style></head>
<body><div class="box"><div class="spin" id="sp"></div><h1 id="h">Updating ismini…</h1><p id="m">Downloading</p></div>
<script>
let tries=0;
async function tick(){
  try{
    const r=await fetch('/api/update-progress');const d=await r.json();
    if(d.status==='done'){document.getElementById('h').textContent='Installed ✓';document.getElementById('m').textContent='Opening ismini…';document.getElementById('sp').style.display='none';setTimeout(()=>location.replace('/'),700);return;}
    if(d.status==='failed'){document.getElementById('h').textContent='Update failed';document.getElementById('m').textContent=(d.error||'');document.getElementById('m').className='err';document.getElementById('sp').style.display='none';return;}
    if(d.status!=='running'&&tries>40){document.getElementById('h').textContent='Waiting for ismini…';document.getElementById('m').textContent='If it does not open, start ismini from your app menu.';document.getElementById('sp').style.display='none';return;}
    document.getElementById('h').textContent=d.status==='running'?'Updating ismini…':'Starting ismini…';
    document.getElementById('m').textContent=d.step||'';
  }catch(e){/* server not up yet */}
  tries++;setTimeout(tick,900);
}
tick();
</script></body></html>`;
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
    }
    else if (req.method === 'GET' && url.pathname === '/api/update-progress') {
      // Status for the progress window. 'running' while the (old) server is mid-update;
      // 'done' once a NEW server is serving (the progress page then redirects to /).
      let status = 'running', step = (updateProgressState && updateProgressState.step) || 'working';
      if (!updating && !busy) { status = 'done'; step = 'ready'; }
      sendJson(res, 200, { status, step, version: APP_VERSION });
    }
    else if (req.method === 'GET' && url.pathname === '/live-tts.js') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(LIVE_TTS_MODULE);
    }
    else if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      // Chromium uses favicon.ico for the window icon (_NET_WM_ICON). Serve it
      // with no-cache so a regenerated icon is picked up immediately (the padded
      // favicon was being cached in the browser profile and re-served as a blurry
      // 16x16 title-bar icon).
      const path = join(__dirname, 'web', 'favicon.ico');
      try { const buf = readFileSync(path); res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/x-icon', 'cache-control': 'no-cache', 'content-length': buf.length }); res.end(buf); }
      catch { return sendJson(res, 404, { error: 'no favicon.ico' }); }
    }
    else if (req.method === 'GET' && url.pathname === '/ismini-avatar.png') {
      // In-app avatar (welcome screen, chat bubbles) + apple-touch-icon. The
      // single statue PNG — the only other icon file is favicon.ico (title bar).
      const path = join(__dirname, 'web', 'ismini-avatar.png');
      try { statSync(path); } catch { return sendJson(res, 404, { error: 'no avatar' }); }
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000' });
      createReadStream(path).pipe(res);
    }
    else if (req.method === 'GET' && url.pathname === '/fonts/cinzel.ttf') {
      const path = join(__dirname, 'web', 'fonts', 'cinzel.ttf');
      try { statSync(path); } catch { return sendJson(res, 404, { error: 'no font' }); }
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'font/ttf', 'cache-control': 'no-cache' });
      createReadStream(path).pipe(res);
    }
    else if (req.method === 'GET' && url.pathname === '/marble.jpeg') {
      const path = join(__dirname, 'web', 'marble.jpeg');
      try { statSync(path); } catch { return sendJson(res, 404, { error: 'no marble' }); }
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/jpeg', 'cache-control': 'no-cache' });
      createReadStream(path).pipe(res);
    }
    else if (req.method === 'GET' && url.pathname === '/stars.gif') {
      const path = join(__dirname, 'web', 'stars.gif');
      try { statSync(path); } catch { return sendJson(res, 404, { error: 'no starfield' }); }
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/gif', 'cache-control': 'no-cache' });
      createReadStream(path).pipe(res);
    }
    else if (req.method === 'GET' && url.pathname === '/Golden_Temple.mp4') {
      // Launch intro video (6s, h264+AAC). Served with a long cache — it's a
      // fixed release asset; the browser keeps it for future launches.
      const path = join(__dirname, 'web', 'Golden_Temple.mp4');
      try { statSync(path); } catch { return sendJson(res, 404, { error: 'no intro video' }); }
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'video/mp4', 'cache-control': 'public, max-age=31536000' });
      createReadStream(path).pipe(res);
    }
    else if (req.method === 'GET' && url.pathname === '/bg.jpg') {
      if (!STATIC_ASSETS.bgJpg) return sendJson(res, 404, { error: 'no background' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400', 'content-length': STATIC_ASSETS.bgJpg.length });
      res.end(STATIC_ASSETS.bgJpg);
    }
    else if (req.method === 'GET' && url.pathname === '/2.jpeg') {
      if (!STATIC_ASSETS.heroImage) return sendJson(res, 404, { error: 'no hero' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/jpeg', 'cache-control': 'no-cache', 'content-length': STATIC_ASSETS.heroImage.length });
      res.end(STATIC_ASSETS.heroImage);
    }
    else if (req.method === 'GET' && url.pathname === '/meander.png') {
      if (!STATIC_ASSETS.meander) return sendJson(res, 404, { error: 'no meander' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/png', 'cache-control': 'no-cache', 'content-length': STATIC_ASSETS.meander.length });
      res.end(STATIC_ASSETS.meander);
    }
    else if (req.method === 'GET' && url.pathname === '/meander-faded.png') {
      if (!STATIC_ASSETS.meanderFaded) return sendJson(res, 404, { error: 'no faded meander' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/png', 'cache-control': 'no-cache', 'content-length': STATIC_ASSETS.meanderFaded.length });
      res.end(STATIC_ASSETS.meanderFaded);
    }
    else if (req.method === 'GET' && url.pathname === '/cogito.jpeg') {
      if (!STATIC_ASSETS.cogito) return sendJson(res, 404, { error: 'no cogito' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/jpeg', 'cache-control': 'no-cache', 'content-length': STATIC_ASSETS.cogito.length });
      res.end(STATIC_ASSETS.cogito);
    }
    else if (req.method === 'GET' && url.pathname === '/transparent.png') {
      if (!STATIC_ASSETS.transparent) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/png', 'cache-control': 'no-cache', 'content-length': STATIC_ASSETS.transparent.length });
      res.end(STATIC_ASSETS.transparent);
    }
    else if (req.method === 'GET' && url.pathname.startsWith('/icons/')) {
      // Model-family logos (model manager). Whitelisted names only, served
      // same-origin so the strict CSP never blocks them. Works fully offline.
      const name = url.pathname.slice('/icons/'.length).replace(/\.png$/i, '').toLowerCase();
      const ICON_WHITELIST = new Set(['cohere', 'deepseek', 'gemini', 'google', 'groq', 'kimi', 'meta', 'microsoft', 'mistral', 'nvidia', 'openai', 'qwen', 'rwkv', 'xai', 'yi']);
      if (!ICON_WHITELIST.has(name)) return sendJson(res, 404, { error: 'no icon' });
      const path = join(__dirname, 'web', 'icons', 'color', name + '.png');
      try { statSync(path); } catch { return sendJson(res, 404, { error: 'no icon' }); }
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' });
      createReadStream(path).pipe(res);
    }
    else if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'connection': 'keep-alive' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      cancelShutdown();
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
      res.on('close', () => {
        clearInterval(ping);
        clients.delete(res);
        // A single SSE disconnect (a tab reload, a second window closing, or an
        // EventSource blip with retry:2000) must NOT kill a running turn — that is
        // what aborted long audits mid-flight. Only abort if NOBODY is left after a
        // short grace period; scheduleShutdown already covers the genuine exit.
        setTimeout(() => {
          if (busy && clients.size === 0) {
            if (agent._abort) { try { agent._abort.abort(); } catch {} }
            try { killActiveChild(); } catch {}
          }
        }, 3000).unref();
        scheduleShutdown('tab closed');
      });
      const model = await detectModel();
      let models = [];
      try {
        const resp = await fetch(`http://localhost:${config.llamaCpp?.port || 8080}/v1/models`, { signal: AbortSignal.timeout(5000) });
        if (resp.ok) {
          const data = await resp.json();
          models = (data.data || []).map(m => ({ id: m.id, name: m.id ? m.id.split('/').pop() : '', loaded: true }));
        }
      } catch {}
      const b0 = await getBackend();
      const backendInfo = b0 ? { state: b0.state, model: b0.currentModel } : { state: 'error', model: null };
      try { res.write(`data: ${JSON.stringify({ type: 'hello', model, busy, messages: visibleMessages(agent.messages).length, contextWindow: agent.contextWindow, models, backend: backendInfo })}\n\n`); } catch {}
    }
    else if (req.method === 'POST' && url.pathname === '/send') {
      if (busy) return sendJson(res, 409, { error: 'agent busy' });
      busy = true; // set immediately to prevent a second request from slipping through
      const b = await getBackend();
      if (!b || b.state !== 'ready') {
        const detail = (b && b._lastError) ? ` (${b._lastError})` : '';
        const msg = !b ? 'The model engine could not start.' : b.state === 'idle' ? 'No model yet — open 🤖 Models and download one.' : b.state === 'starting' ? 'Your model is still loading. ⏳' : `The engine stopped${detail}.`;
        busy = false;
        return sendJson(res, 409, { error: msg });
      }
      let body;
      try { body = await readBody(req, MAX_SEND_BODY_BYTES); }
      catch (e) { busy = false; throw e; } // 413 etc. — must not wedge `busy`
      let payload;
      try { payload = JSON.parse(body); } catch { busy = false; return sendJson(res, 400, { error: 'expected JSON' }); }
      const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
      let image;
      try { image = validateImageAttachment(payload?.image); }
      catch (e) { busy = false; return sendJson(res, 400, { error: e?.message || 'invalid image attachment' }); }
      if (!text && !image) { busy = false; return sendJson(res, 400, { error: 'enter a message or attach an image' }); }
      // (No redundant size check here: validateImageAttachment already rejects decoded
      // images over MAX_IMAGE_BYTES. The old check compared the BASE64 string length to
      // the decoded-byte limit, wrongly rejecting real ~3 MiB images as "exceeds 4 MiB".)
      const content = image ? [{ type: 'text', text: text || 'What is in this image?' }, { type: 'image_url', image_url: { url: image.dataUrl } }] : text;
      sendJson(res, 202, { ok: true });

      // ── Greeting logic (once per calendar day, tracked by the server) ──
      if (text && isGreeting(text) && !image) {
        const state = readGreetState();
        const isFreshDay = state.lastGreeted !== todayStr();
        if (isFreshDay) {
          const hasName = profileHas('Name');
          const hasLoc = profileHas('Location');
          const now = nowHuman();
          const dateLine = `Today is ${now} — this is the REAL date and time from the server; state it exactly like this and NEVER invent or change it (do not run date, do not guess).`;
          let note;
          if (hasName && hasLoc) {
            note = `[MANDATORY GREETING — DO NOT SKIP ANY PART]\nYou MUST include ALL of these in your reply:\n1. Greet the user by name\n2. State: "Today is ${now}" (exact — never change)\n3. Call the weather tool with their location\n4. Ask "How can I help you?"\nIf any part is missing, your reply is WRONG. The weather tool call is REQUIRED here.`;
          } else if (hasName && !hasLoc) {
            note = `[MANDATORY GREETING — DO NOT SKIP ANY PART]\nYou MUST include ALL of these in your reply:\n1. Greet the user by name\n2. State: "Today is ${now}" (exact — never change)\n3. Ask where they live (you need location for weather)\nIf any part is missing, your reply is WRONG.`;
          } else if (!hasName && hasLoc) {
            note = `[MANDATORY GREETING — DO NOT SKIP ANY PART]\nYou MUST include ALL of these in your reply:\n1. Greet warmly\n2. State: "Today is ${now}" (exact — never change)\n3. Call the weather tool with their location\n4. Ask what to call them (their name)\nIf any part is missing, your reply is WRONG. The weather tool call is REQUIRED here.`;
          } else {
            note = `[MANDATORY GREETING — DO NOT SKIP ANY PART]\nYou MUST include ALL of these in your reply:\n1. Greet warmly WITHOUT a name (profile is empty — do NOT guess name or location)\n2. State: "Today is ${now}" (exact — never change)\n3. SKIP weather (no location yet)\n4. Invite them to share about themselves (name, location, hobby)\nIf any part is missing, your reply is WRONG. Do NOT mention the profile or blank fields.`;
          }
          // Append proactive memory hint (if any) so ismini can naturally
          // bring up a past topic in her greeting — like a friend who remembers.
          const hint = getProactiveHint();
          if (hint) note += hint;

          markGreeted();
          lastUserMessageAt = Date.now();
          nudgeCount = 0;
          runTurn(content, note);
        } else {
          // Same day, already greeted → still give weather (every session start).
          const hasName = profileHas('Name');
          const hasLoc = profileHas('Location');
          const now = nowHuman();
          const dateLine = `Today is ${now} — this is the REAL date and time from the server; state it exactly like this and NEVER invent or change it (do not run date, do not guess).`;
          let note;
          if (hasName && hasLoc) {
            note = `[MANDATORY GREETING — DO NOT SKIP ANY PART]\nYou MUST include ALL of these in your reply:\n1. Greet the user by name\n2. State: "Today is ${now}" (exact — never change)\n3. Call the weather tool with their location\n4. Ask how they are or how their day is going\nIf any part is missing, your reply is WRONG. The weather tool call is REQUIRED here.`;
          } else if (hasName && !hasLoc) {
            note = `[MANDATORY GREETING — DO NOT SKIP ANY PART]\nYou MUST include ALL of these in your reply:\n1. Greet the user by name\n2. State: "Today is ${now}" (exact — never change)\n3. Ask how they are or how their day is going\nIf any part is missing, your reply is WRONG.`;
          } else if (!hasName && hasLoc) {
            note = `[MANDATORY GREETING — DO NOT SKIP ANY PART]\nYou MUST include ALL of these in your reply:\n1. Greet warmly\n2. State: "Today is ${now}" (exact — never change)\n3. Call the weather tool with their location\n4. Ask how they are\nIf any part is missing, your reply is WRONG. The weather tool call is REQUIRED here.`;
          } else {
            note = `[MANDATORY GREETING — DO NOT SKIP ANY PART]\nYou MUST include ALL of these in your reply:\n1. Greet warmly WITHOUT a name (profile is empty — do NOT guess)\n2. State: "Today is ${now}" (exact — never change)\n3. SKIP weather (no location yet)\n4. Invite them to share about themselves\nIf any part is missing, your reply is WRONG.`;
          }
          lastUserMessageAt = Date.now();
          nudgeCount = 0;
          runTurn(content, note);
        }
      } else {
        lastUserMessageAt = Date.now();
        nudgeCount = 0;
        runTurn(content); // runTurn manages busy: sets true, resets in finally
      }
    }
    else if (req.method === 'POST' && url.pathname === '/pause') {
      if (!busy) return sendJson(res, 409, { error: 'agent not running' });
      // If a tool is waiting on a confirmation prompt, settle it immediately so the
      // turn doesn't hang for up to CONFIRM_TIMEOUT_MS (2 min).
      if (pendingConfirm) { try { pendingConfirm.finish(false); } catch {} }
      agent.pause();
      sendJson(res, 200, { ok: true });
    }
    else if (req.method === 'POST' && url.pathname === '/confirm') {
      const body = await readBody(req);
      let approved;
      try { approved = JSON.parse(body).approved; } catch { return sendJson(res, 400, { error: 'expected { approved: bool }' }); }
      if (typeof approved !== 'boolean') return sendJson(res, 400, { error: 'expected { approved: bool }' });
      if (!pendingConfirm) return sendJson(res, 200, { ok: false, ignored: true });
      pendingConfirm.finish(approved);
      broadcast({ type: 'confirmed', approved });
      sendJson(res, 200, { ok: true, approved });
    }
    else if (req.method === 'POST' && url.pathname === '/new') {
      if (busy) return sendJson(res, 409, { error: 'agent busy' });
      agent.reset();
      clearCurrentConversation(); // "New chat" clears the saved conversation
      broadcast({ type: 'reset', sessionId: null });
      refreshCtxChip(); // chip: new conversation → fresh (low) count
      // Reset nudge state for the fresh conversation
      lastUserMessageAt = Date.now();
      nudgePending = false;
      nudgeCount = 0;
      sendJson(res, 200, { ok: true, sessionId: null });
    }
    else if (req.method === 'GET' && url.pathname === '/api/sudo') {
      sendJson(res, 200, { enabled: agent.allowSudo });
    }
    else if (req.method === 'POST' && url.pathname === '/api/sudo') {
      const body = await readBody(req);
      let enabled;
      try { enabled = JSON.parse(body).enabled; } catch { return sendJson(res, 400, { error: 'expected { enabled: bool }' }); }
      if (typeof enabled !== 'boolean') return sendJson(res, 400, { error: 'expected { enabled: bool }' });
      agent.allowSudo = enabled;
      config.tools = config.tools || {};
      config.tools.sudo = enabled;
      try { writeFileSync(join(__dirname, 'config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8'); } catch {}
      sendJson(res, 200, { ok: true, enabled });
    }
    else if (req.method === 'POST' && url.pathname === '/api/uninstall') {
      // UNINSTALL from the web UI. RELIABLE-TRIGGER DESIGN:
      // The browser click is an unreliable way to start the uninstall script — this
      // server is what the script kills, so the HTTP response often never arrives and
      // a spawn() here may be killed before it does anything (ismini keeps running,
      // model still loaded). Instead we do TWO things:
      //   1) Write an "uninstall request" file (~/ismini/.uninstall-request containing
      //      "full" or "preserve"). The `ismini` launcher checks for this file on every
      //      launch and runs the matching script — so even if THIS server dies before
      //      doing anything, the next time the user touches the ismini icon the
      //      uninstall completes. This is the reliable path.
      //   2) ALSO try to run the script right now (best-effort), so the common case
      //      (user clicks Uninstall and waits) finishes immediately without needing a
      //      second launch. If this server dies mid-spawn, no harm — path (1) covers it.
      const body = await readBody(req);
      let mode;
      try { mode = JSON.parse(body).mode; } catch { return sendJson(res, 400, { error: 'expected { mode: "full" | "preserve" }' }); }
      if (mode !== 'full' && mode !== 'preserve') return sendJson(res, 400, { error: 'expected mode "full" or "preserve"' });
      const script = mode === 'full' ? 'uninstall.sh' : 'uninstall-preserve.sh';
      const scriptPath = join(__dirname, script);
      if (!existsSync(scriptPath)) return sendJson(res, 500, { error: script + ' not found in the app folder' });

      // (1) Write the request file FIRST — this is the reliable trigger.
      try {
        const reqFile = join(__dirname, '.uninstall-request');
        writeFileSync(reqFile, mode + '\n', 'utf8');
        console.log('[uninstall] request file written: ' + mode);
      } catch (e) { console.error('[uninstall] could not write request file:', e.message); }

      // Respond, then best-effort run the script now.
      sendJson(res, 200, { ok: true, mode });
      console.log('[uninstall] running ' + script);
      try {
        const child = spawn('bash', [scriptPath, '--yes'], { detached: true, stdio: 'ignore' });
        child.unref();
      } catch (e) { console.error('[uninstall] spawn failed (request file will handle it on next launch):', e.message); }
    }
    else if (req.method === 'GET' && url.pathname === '/api/window-size') {
      const ws = config.windowSize;
      const ok = ws && Number.isInteger(ws.width) && Number.isInteger(ws.height) && ws.width >= 200 && ws.height >= 150;
      sendJson(res, 200, ok ? { width: ws.width, height: ws.height } : {});
    }
    else if (req.method === 'POST' && url.pathname === '/api/window-size') {
      const body = await readBody(req);
      let width, height;
      try { width = JSON.parse(body).width; height = JSON.parse(body).height; } catch { return sendJson(res, 400, { error: 'expected { width: int, height: int }' }); }
      width = Math.round(Number(width)); height = Math.round(Number(height));
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 200 || width > 8000 || height < 150 || height > 8000) {
        return sendJson(res, 400, { error: 'expected integer width (200-8000) and height (150-8000)' });
      }
      config.windowSize = { width, height };
      try { writeFileSync(join(__dirname, 'config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8'); } catch {}
      sendJson(res, 200, { ok: true, width, height });
    }
    else if (req.method === 'GET' && url.pathname === '/api/context') {
      // Report the configured context length and what the backend is actually using.
      let activeCtx = null;
      try { const b = await getBackend(); activeCtx = b?.status?.()?.context || null; } catch {}
      const cfg = Number(config.llamaCpp?.context);
      sendJson(res, 200, {
        active: activeCtx || null,
        configured: Number.isFinite(cfg) && cfg > 0 ? cfg : 8192,
      });
    }
    else if (req.method === 'POST' && url.pathname === '/api/context') {
      const body = await readBody(req);
      let value;
      try { value = JSON.parse(body).value; } catch { return sendJson(res, 400, { error: 'expected { value: int }' }); }
      if (busy) return sendJson(res, 409, { error: 'ismini is busy — try again in a moment' });
      const b = await getBackend();
      if (!b) return sendJson(res, 503, { error: 'backend not available' });
      const v = Math.round(Number(value));
      if (!Number.isInteger(v) || v < 4096 || v > 262144) return sendJson(res, 400, { error: 'context must be an integer 4096–262144' });
      config.llamaCpp = config.llamaCpp || {};
      config.llamaCpp.context = v;
      config.agent = config.agent || {};
      config.agent.contextWindow = v;
      try { writeFileSync(join(__dirname, 'config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8'); } catch {}
      // Restart the backend so the new -c takes effect (KV cache is allocated at
      // llama-server startup, so a context change requires a restart).
      broadcast({ type: 'toast', msg: 'Applying context length… (reloading model)' });
      const ok = await b.switchModel(b.currentModel);
      if (!ok) return sendJson(res, 500, { error: 'Could not restart the model — context change not applied' });
      const det = await detectLoadedModel();
      applyLoadedModel(agent, det, config);
      broadcast({ type: 'toast', msg: `Context length set to ${v.toLocaleString()} tokens` });
      sendJson(res, 200, { ok: true, active: v, value: v });
    }
    else if (req.method === 'GET' && url.pathname === '/api/pick-file') {
      const m = url.searchParams.get('mode');
      const mode = m === 'folder' ? 'folder' : m === 'image' ? 'image' : 'file';
      pickLockPromise = pickLockPromise.then(async () => {
        const r = await pickNativeFile(mode);
        if (r.path) {
          if (mode === 'image') {
            const img = readImageAsDataUrl(r.path);
            if (img.error) return sendJson(res, 200, { ok: false, error: img.error });
            return sendJson(res, 200, { ok: true, path: r.path, ...img });
          }
          return sendJson(res, 200, { ok: true, path: r.path });
        }
        if (r.cancelled) return sendJson(res, 200, { ok: false, cancelled: true });
        sendJson(res, 503, { error: r.error });
      }).catch(err => sendJson(res, 500, { error: err.message }));
      await pickLockPromise;
    }
    else if (req.method === 'GET' && url.pathname === '/state') {
      const model = await detectModel();
      sendJson(res, 200, { busy, model, messages: visibleMessages(agent.messages).length, contextWindow: agent.contextWindow, maxTokens: agent.maxTokens, sessionId: null });
    }
    else if (req.method === 'GET' && url.pathname === '/transcript') {
      const msgs = visibleMessages(agent.messages);
      sendJson(res, 200, { messages: msgs, busy, sessionId: null });
    }
    else if (req.method === 'GET' && url.pathname === '/api/check-update') {
      let currentVersion;
      try { currentVersion = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version; } catch { currentVersion = APP_VERSION || '0.0.0'; }
      try {
        const r = await fetch('https://api.github.com/repos/tasosdelotas/ismini-linux/releases/latest');
        if (!r.ok) throw new Error('Failed to check GitHub');
        const data = await r.json();
        const latestVersion = data.tag_name.replace(/^v/, '');
        const [curMaj, curMin, curPat] = currentVersion.split('.').map(Number);
        const [latMaj, latMin, latPat] = latestVersion.split('.').map(Number);
        const isNewer = latMaj > curMaj || (latMaj === curMaj && latMin > curMin) || (latMaj === curMaj && latMin === curMin && latPat > curPat);
        sendJson(res, 200, { currentVersion, latestVersion, tagName: data.tag_name, hasUpdate: isNewer, releaseUrl: data.html_url, body: data.body ? data.body.substring(0, 500) : '' });
      } catch (err) { sendJson(res, 200, { currentVersion, latestVersion: null, hasUpdate: false, error: err.message }); }
    }
    else if (req.method === 'POST' && url.pathname === '/api/download-update') {
      // AUTO-UPDATE = download the release zip, extract it, then drive install.sh
      // (reusing the SAME safe in-place logic as a manual reinstall: config.json
      // replace+backup, icon/hicolor regeneration, stale-file cleanup, bundled-Node
      // check). We do NOT do a raw rsync/cp — that would bypass all of that and could
      // leave a broken install. Then we stop ONLY ismini's own server (not a broad
      // pkill) and relaunch.
      const TAG_RE = /^v\d+\.\d+\.\d+[a-z0-9]*$/; // allow v16.1.0 and v13.0.2d-style tags
      try {
        const body = await readBody(req, 256);
        const payload = JSON.parse(body);
        const tagName = (payload.tagName || '').trim();
        if (!tagName || !TAG_RE.test(tagName)) return sendJson(res, 400, { error: 'Invalid tag' });
        if (busy) return sendJson(res, 409, { error: 'agent busy' });
        if (updating) return sendJson(res, 409, { error: 'update already in progress' });
        updating = true; // block auto-exit for the whole update (download + install)
        // Hoisted so the catch/finally can report failure and clean up — defining
        // these inside the try made early failures throw a swallowed ReferenceError.
        let tempDir = null;
        const updateProgress = (step, message) => { updateProgressState = { step, message }; try { broadcast({ type: 'updateProgress', step, message }); } catch {} };

        // SIMPLE, RELIABLE UPDATE FLOW (no self-restart):
        //   1) download the release asset
        //   2) extract
        //   3) install into ~/ismini (install.sh --no-stop: does NOT kill THIS server)
        //   4) tell the user: "Close and reopen ismini to finish the update."
        // The server keeps running the OLD code (already in memory) the whole time, so
        // progress updates keep flowing and nothing crashes. The new version takes effect
        // on the user's next launch — simple, predictable, no fragile process juggling.
        //
        // 1) Resolve the release + download the release asset.
        updateProgress('downloading', 'Downloading ismini… (this can take a minute)');
        const releaseResp = await fetch(`https://api.github.com/repos/tasosdelotas/ismini-linux/releases/tags/${encodeURIComponent(tagName)}`);
        if (!releaseResp.ok) throw new Error('GitHub release not found');
        const releaseData = await releaseResp.json();
        // PREFER the double-click installer ASSET (ismini-vX.Y.Z-linux-x64.AppImage — a fat
        // bash script with a tar.gz payload; running it does split + extract + install.sh).
        // Fall back to the classic .zip asset (older releases), then to the Source-code zipball
        // ONLY if nothing else exists — but warn, because the zipball ships Git-LFS *pointer
        // files* (not real binaries) unless the repo has LFS-in-archives enabled.
        const assets = releaseData.assets || [];
        const appImageAsset = assets.find(a => /\.AppImage$/i.test(a.name) && /linux|ismini/i.test(a.name))
          || assets.find(a => /\.AppImage$/i.test(a.name));
        const zipAsset = assets.find(a => /\.zip$/i.test(a.name) && /linux|ismini/i.test(a.name))
          || assets.find(a => /\.zip$/i.test(a.name));
        const asset = appImageAsset || zipAsset;
        const archiveUrl = asset ? asset.browser_download_url : releaseData.zipball_url;
        if (!archiveUrl) throw new Error('Release has no downloadable archive (no AppImage/zip asset and no zipball)');
        const isAppImage = !!(appImageAsset && asset === appImageAsset);
        console.log('[update] Downloading:', asset ? `ASSET ${asset.name}${isAppImage ? ' (installer)' : ''}` : 'zipball (LFS pointer risk!)');
        const archiveResp = await fetch(archiveUrl, { signal: AbortSignal.timeout(300000), redirect: 'follow' });
        if (!archiveResp.ok) throw new Error('Download failed');
        const archivePath = join(homedir(), '.ismini-update.zip');
        writeFileSync(archivePath, Buffer.from(await archiveResp.arrayBuffer()));

        let sourceDir = null;

        if (isAppImage) {
          // 2a) AppImage installer: it IS the install. Running it splits its own payload,
          //     extracts, and runs install.sh. We pass --no-stop THROUGH to install.sh so it
          //     does NOT kill THIS server mid-update (the updater must stay alive to report).
          updateProgress('installing', 'Installing…');
        } else {
          // 2b) Classic zip: extract to a temp dir and find the release folder.
          updateProgress('extracting', 'Extracting…');
          tempDir = join(homedir(), '.ismini-update-temp');
          spawnSync('bash', ['-c', `rm -rf '${tempDir}' && mkdir -p '${tempDir}'`], { stdio: 'inherit' });
          spawnSync('unzip', ['-q', '-o', archivePath, '-d', tempDir], { stdio: 'inherit' });
          // The release archive has a single top-level folder. Its name differs by source:
          //   • GitHub auto-zipball → 'tasosdelotas-ismini-linux-<tag>/'
          //   • our uploaded asset  → 'ismini/'
          //   • a flat zip (no wrapper) → files sit directly in tempDir
          // Find the folder that actually contains install.sh (works for all three).
          const entries = readdirSync(tempDir);
          const topDirs = entries.filter(d => {
            if (!existsSync(join(tempDir, d))) return false; // must be a directory
            return existsSync(join(tempDir, d, 'install.sh'));
          });
          if (topDirs.length === 1) {
            sourceDir = join(tempDir, topDirs[0]);
          } else if (topDirs.length > 1) {
            // Multiple wrappers — pick the one whose name looks like an ismini release.
            const pick = topDirs.find(d => /ismini/i.test(d)) || topDirs[0];
            sourceDir = join(tempDir, pick);
          } else if (existsSync(join(tempDir, 'install.sh'))) {
            sourceDir = tempDir; // flat zip, files at top level
          } else {
            throw new Error('Could not find install.sh in the release archive (unexpected zip layout)');
          }
        }

        updateProgress('installing', 'Installing…');

        // 3) INSTALL FIRST (while we're still alive so we can report the result). This
        //    ordering is the fix for "Failed to fetch" / silent crash: the previous version
        //    killed the server BEFORE install — and because `server.pid` / `process.pid`
        //    both point at THIS process, it was SIGKILLing ITSELF mid-update (instant, no
        //    error). Pass --no-stop so install.sh does NOT kill THIS server (the updater) —
        //    it would otherwise abort the update mid-flight.
        let installResult;
        if (isAppImage) {
          // The installer script passes its extra args through to install.sh, so
          // `bash <AppImage> --no-stop` reaches install.sh as --no-stop.
          installResult = spawnSync('bash', [archivePath, '--no-stop'], { stdio: 'inherit', timeout: 300000 });
        } else {
          installResult = spawnSync('bash', [join(sourceDir, 'install.sh'), '--no-stop'], { stdio: 'inherit', timeout: 300000 });
        }
        if (installResult.error || installResult.status !== 0) {
          const msg = installResult.error ? installResult.error.message : `installer exited with code ${installResult.status}`;
          throw new Error('Install failed: ' + msg);
        }

        // 4) Clean up the temp artifacts (safe — the payload is already installed).
        try { unlinkSync(archivePath); } catch {}
        if (!isAppImage) {
          try { spawnSync('rm', ['-rf', tempDir], { stdio: 'ignore' }); } catch {}
        }

        // 5) DONE. The new version is on disk in ~/ismini, but THIS server is still
        //    running the OLD code (already in memory) — which is exactly what we want:
        //    it stays alive to report success and keep the progress banner up. We do NOT
        //    stop the backend, kill the server, or spawn a relaunch watchdog (all of that
        //    was the fragile auto-restart that kept failing). The new version takes effect
        //    on the user's next launch, so we just tell them to close + reopen ismini.
        console.log('[update] installed. Keeping the server running — user will close + reopen ismini.');
        updateProgress('done', 'Installed ✓ — please close and reopen ismini to use the new version.');
        sendJson(res, 200, { success: true, version: tagName, message: 'Update installed. Close and reopen ismini to use the new version.' });
      } catch (err) {
        console.error('[update] Error:', err);
        updating = false;
        // Report failure to the progress page so the user sees 'Update failed'
        // instead of a spinner that never resolves.
        try { updateProgress('failed', err.message || 'Update failed'); } catch {}
        sendJson(res, 500, { error: 'Update failed: ' + err.message });
      } finally {
        // The server keeps running the old code (no self-kill in the success path), so
        // this always runs. Reset the guard so a later update can start and the auto-exit
        // logic isn't left wedged while `updating` is true.
        try { if (updating) { updating = false; } } catch {}
      }
    }
    // Session management endpoints removed — archive.jsonl is the single memory system.
    // ══════════════════════════════════════════════════════════════
    // GET /api/models — Recursive local scan + server loaded model
    // ══════════════════════════════════════════════════════════════
    else if (req.method === 'GET' && url.pathname === '/api/models') {
      try {
        // Helper: strip .gguf + trailing quant tag from a model filename
        const cleanModelName = (s) => {
          let n = String(s || '').replace(/\.gguf$/i, '');
          n = n.replace(/[-_.]?(q\d{1,2}[_\w]*)$/i, '').replace(/[-_.]+$/, '');
          return n;
        };

        let serverModels = [];
        try {
          const root = `http://localhost:${config.llamaCpp?.port || 8080}`;
          const resp = await fetch(root + '/v1/models', { signal: AbortSignal.timeout(3000) });
          if (resp.ok) {
            const data = await resp.json();
            serverModels = (data.data || []).map(m => ({
              id: m.id,
              name: m.id ? cleanModelName(m.id.split('/').pop()) : '',
              loaded: true,
              local: false,
            }));
          }
        } catch {}

        let localModels = [];
        const scanPaths = [
          { dir: join(DATA_DIR, 'models'), prefix: '' },
          { dir: join(homedir(), '.cache', 'lm-studio', 'models'), prefix: 'lm-studio/' },
          { dir: join(homedir(), '.lmstudio', 'models'), prefix: 'lm-studio-old/' },
        ];

        function scanDir(baseDir, prefix, subDir, basePath) {
          if (!existsSync(baseDir)) return;
          const fullPath = subDir ? join(baseDir, subDir) : baseDir;
          if (!existsSync(fullPath)) return;
          let entries;
          try { entries = readdirSync(fullPath, { withFileTypes: true }); } catch { return; }
          for (const entry of entries) {
            const entryPath = join(fullPath, entry.name);
            let isDir = entry.isDirectory();
            let isFile = entry.isFile();
            if (entry.isSymbolicLink()) {
              try {
                const st = statSync(entryPath);
                isDir = st.isDirectory();
                isFile = st.isFile();
              } catch { continue; }
            }
            if (isDir) {
              if (!entry.name.startsWith('.') && entry.name !== '__MACOSX') {
                const newSubDir = subDir ? `${subDir}/${entry.name}` : entry.name;
                const newBasePath = basePath ? `${basePath}/${entry.name}` : entry.name;
                scanDir(baseDir, prefix, newSubDir, newBasePath);
              }
            } else if (isFile && entry.name.toLowerCase().endsWith('.gguf')) {
              if (/mmproj/i.test(entry.name)) continue;
              try {
                const st = statSync(entryPath);
                const sizeBytes = st.size;
                const sizeStr = sizeBytes >= 1073741824
                  ? (sizeBytes / 1073741824).toFixed(1) + ' GB'
                  : Math.round(sizeBytes / 1048576) + ' MB';
                const relPath = basePath ? `${basePath}/${entry.name}` : entry.name;
                const rawName = entry.name.replace(/\.gguf$/i, '');
                const displayName = cleanModelName(entry.name);
                const fullId = prefix + relPath;
                const isLoaded = serverModels.some(sm =>
                  sm.id === fullId || sm.id === relPath || sm.id === entry.name ||
                  sm.name === displayName || sm.id.split('/').pop() === displayName
                );
                localModels.push({
                  id: 'local/' + fullId,
                  name: displayName,
                  loaded: isLoaded,
                  local: true,
                  size: sizeStr,
                });
              } catch {}
            }
          }
        }

        for (const { dir, prefix } of scanPaths) {
          scanDir(dir, prefix, '', '');
        }

        // Dedupe: a server model is a duplicate if any local model has the same filename (basename).
        const localBasenames = new Set(localModels.map(m => m.id.split('/').pop()));
        const serverOnly = serverModels.filter(m => !localBasenames.has(m.id.split('/').pop()));
        sendJson(res, 200, { models: [...localModels, ...serverOnly] });
      } catch (err) {
        console.error('[models] Scan failed:', err);
        sendJson(res, 500, { error: 'Failed to fetch models: ' + err.message });
      }
    }
    // ══════════════════════════════════════════════════════════════
    // POST /api/model/switch
    // ══════════════════════════════════════════════════════════════
    else if (req.method === 'POST' && url.pathname === '/api/model/switch') {
      try {
        const body = await readBody(req, 8192);
        const payload = JSON.parse(body);
        const targetId = payload.modelId;
        if (!targetId) return sendJson(res, 400, { error: 'modelId required' });
        if (busy) return sendJson(res, 409, { error: 'agent busy' });
        const b = await getBackend();
        if (!b) return sendJson(res, 503, { error: 'backend not available' });
        let modelFile = targetId.startsWith('local/') ? targetId.slice('local/'.length) : targetId;
        broadcast({ type: 'toast', msg: 'Switching model…' });
        const ok = await b.switchModel(modelFile);
        if (!ok) return sendJson(res, 500, { error: 'Could not start model' });
        broadcast({ type: 'modelSwitch', id: modelFile });
        const det = await detectLoadedModel();
        applyLoadedModel(agent, det, config);
        sendJson(res, 200, { ok: true, message: 'Model switched', loadedModel: det });
      } catch (err) {
        sendJson(res, 500, { error: 'Failed to switch: ' + err.message });
      }
    }
    // ══════════════════════════════════════════════════════════════
    // HuggingFace Model Manager endpoints
    // ══════════════════════════════════════════════════════════════
    else if (req.method === 'GET' && url.pathname === '/api/huggingface/models') {
      try {
        const search = (url.searchParams.get('search') || '').trim();
        const sort = url.searchParams.get('sort') || 'popular';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '150', 10), 200);
        const officialOnly = url.searchParams.get('official') !== '0';

        const OFFICIAL_AUTHORS = [
          'Qwen', 'meta-llama', 'meta-models', 'google', 'mistralai',
          'deepseek-ai', 'HuggingFaceTB', 'microsoft', 'nvidia',
          'stabilityai', 'BAAI', 'THUDM', '01-ai'
        ];
        const officialSet = new Set(OFFICIAL_AUTHORS.map(a => a.toLowerCase()));

        const QUANTIZERS = [
          'unsloth', 'bartowski', 'MaziyarPanahi', 'mradermacher',
          'QuantFactory', 'TheBloke', 'NousResearch'
        ];

        const hfSort = sort === 'latest' ? 'lastModified' : 'downloads';
        let merged = [];

        const fetchAuthor = async (author, extra = '') => {
          const aUrl = `https://huggingface.co/api/models?author=${encodeURIComponent(author)}&filter=gguf&sort=${hfSort}&direction=-1&limit=40${extra}`;
          try {
            const r = await fetch(aUrl, { signal: AbortSignal.timeout(15000), headers: hfHeaders() });
            if (!r.ok) return [];
            return await r.json();
          } catch { return []; }
        };

        if (search) {
          if (officialOnly) {
            const perAuthor = await Promise.all(OFFICIAL_AUTHORS.map(a =>
              fetchAuthor(a, `&search=${encodeURIComponent(search)}`)
            ));
            for (const list of perAuthor) for (const m of (list || [])) merged.push(m);
          } else {
            const apiUrl = `https://huggingface.co/api/models?search=${encodeURIComponent(search)}&filter=gguf&sort=${hfSort}&direction=-1&limit=150`;
            try {
              const r = await fetch(apiUrl, { signal: AbortSignal.timeout(15000), headers: hfHeaders() });
              if (r.ok) merged = await r.json() || [];
            } catch {}
          }
        } else {
          const authors = officialOnly ? OFFICIAL_AUTHORS : [...OFFICIAL_AUTHORS, ...QUANTIZERS];
          const perAuthor = await Promise.all(authors.map(a => fetchAuthor(a)));
          for (const list of perAuthor) for (const m of (list || [])) merged.push(m);
        }

        const seen = new Set();
        const dedup = [];
        for (const m of merged) {
          if (!m?.id || seen.has(m.id)) continue;
          seen.add(m.id);
          dedup.push(m);
        }

        if (sort === 'latest') {
          dedup.sort((a, b) => new Date(b.lastModified || 0) - new Date(a.lastModified || 0));
        } else {
          dedup.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
        }

        let installed = {};
        try { installed = JSON.parse(readFileSync(join(DATA_DIR, 'models', 'installed.json'), 'utf8')); } catch {}

        sendJson(res, 200, {
          models: dedup.slice(0, limit).map(m => {
            // ── IMPROVED SIZE REGEX ──
            // Check repo name separately for better matching of patterns like
            // "Qwen2.5-VL-7B-Instruct-GGUF", "Llama-3.2-3B", "0.5B", etc.
            const repoName = m.id.split('/').pop() || '';
            const sizeMatch = repoName.match(/(\d+(?:\.\d+)?)\s*[BbMm]\b/)
              || m.id.match(/(\d+(?:\.\d+)?)[BbMm](?![a-z])/);
            const sizeLabel = sizeMatch ? sizeMatch[0].toUpperCase().replace(/\s+/g, '') : null;
            return {
              id: m.id,
              author: m.id.split('/')[0],
              downloads: m.downloads || 0,
              lastModified: m.lastModified || '',
              gated: !!(m.gated),
              avatar: `https://huggingface.co/api/avatars/${m.id.split('/')[0]}`,
              size: sizeLabel,
            };
          }),
          installed: Object.keys(installed),
          hasToken: !!getHfToken(),
          officialOnly,
        });
      } catch (err) { sendJson(res, 500, { error: 'Failed to fetch: ' + err.message }); }
    }
    else if (req.method === 'GET' && url.pathname === '/api/huggingface/model-details') {
      const modelId = url.searchParams.get('modelId');
      if (!modelId) return sendJson(res, 400, { error: 'modelId required' });
      try {
        const resp = await fetch(`https://huggingface.co/api/models/${modelId}?blobs=true`, { signal: AbortSignal.timeout(30000), headers: hfHeaders() });
        if (!resp.ok) throw new Error('HuggingFace error: ' + resp.status);
        const data = await resp.json();

        const fmt = (b) => !b ? '' : (b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.round(b / 1048576) + ' MB');
        const ggufs = (data.siblings || [])
          .filter(f => f.rfilename?.toLowerCase().endsWith('.gguf'))
          .filter(f => !/(imatrix|mmproj)/i.test(f.rfilename))
          .filter(f => !/-\d{5}-of-\d{5}/.test(f.rfilename))
          .map(f => ({ file: f.rfilename, bytes: f.size || 0, size: fmt(f.size || 0) }))
          .sort((a, b) => a.bytes - b.bytes);

        const recommended = ggufs.find(f => /q4_k_m/i.test(f.file)) || ggufs.find(f => /q4/i.test(f.file)) || ggufs[0] || null;

        const license = data.cardData?.license || '';

        // ── Smart description: strip HTML/markup, pick first real prose paragraph ──
        const stripHtml = (s) => String(s || '')
          .replace(/<\s*(img|br|hr|input|link|meta|a)\b[^>]*>/gi, ' ')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
          .replace(/\s+/g, ' ')
          .trim();
        const isRealProse = (s) => {
          const clean = stripHtml(s);
          if (clean.length < 30) return false;
          // Must be mostly letters (reject CSS, emoji blocks, badge spam)
          const letters = (clean.match(/[A-Za-z]/g) || []).length;
          if (letters / clean.length < 0.60) return false;
          // Reject markdown headers, tables, code fences
          if (/^\s*#{1,6}\s/.test(s)) return false;
          if (/^\s*\|/.test(s)) return false;
          if (clean.startsWith('```')) return false;
          // Reject CSS fragments (comments, properties, selectors)
          if (clean.startsWith('/*') || clean.startsWith('*') && clean.includes('*/')) return false;
          if (/\b(border|margin|padding|display|width|height|color|font|background|overflow|position)\s*[:=]/i.test(clean)) return false;
          if (/\{[^}]*\}/.test(clean) && letters / clean.length < 0.5) return false;
          // Reject lines that are mostly URLs or badges
          if ((clean.match(/https?:\/\//g) || []).length > 2) return false;
          // Reject pipe-separated metadata ("Hugging Face | GitHub | License : ...")
          const pipeCount = (clean.match(/\|/g) || []).length;
          if (pipeCount >= 3) return false;
          // Reject bold-only lines like "**Authors:** ... **License:** ..."
          const boldMatches = (clean.match(/\*\*[^*]+\*\*/g) || []);
          if (boldMatches.length >= 2 && boldMatches.join('').length / clean.length > 0.4) return false;
          return true;
        };

        let description = '';
        const cand = data.cardData?.description || data.cardData?.summary;
        if (cand && isRealProse(cand)) description = stripHtml(cand).slice(0, 600);
        if (!description) {
          try {
            const md = await fetch(`https://huggingface.co/${modelId}/raw/main/README.md`, { signal: AbortSignal.timeout(15000), headers: hfHeaders() });
            if (md.ok) {
              const text = await md.text();
              const body = text.replace(/^---[\s\S]*?---/, '');
              const paragraphs = body.split(/\n\s*\n/).map(p => p.trim());
              const found = paragraphs.find(p => p && isRealProse(p));
              if (found) description = stripHtml(found).slice(0, 600);
            }
          } catch {}
        }

        // ── IMPROVED PARAMS REGEX (same fix as size) ──
        const repoName = modelId.split('/').pop() || '';
        const paramsMatch = repoName.match(/(\d+(?:\.\d+)?)\s*[BbMm]\b/)
          || modelId.match(/(\d+(?:\.\d+)?)[BbMm](?![a-z])/);
        const params = paramsMatch ? paramsMatch[0].toUpperCase().replace(/\s+/g, '') : '';

        // Fetch full README for the detail pane (LM Studio style)
        let readme = '';
        try {
          const readmeResp = await fetch(`https://huggingface.co/${modelId}/raw/main/README.md`, { signal: AbortSignal.timeout(15000), headers: hfHeaders() });
          if (readmeResp.ok) {
            const readmeText = await readmeResp.text();
            // Strip frontmatter, keep the rest as markdown
            readme = readmeText.replace(/^---[\s\S]*?---\n?/, '');
          }
        } catch {}

        sendJson(res, 200, { id: modelId, name: (data.id || modelId).split('/').pop(), author: modelId.split('/')[0], description: description || 'No description available.', license, params, downloads: data.downloads || 0, likes: data.likes || 0, ggufs, recommended, gated: !!(data.gated), gatedType: data.gated === 'manual' ? 'manual' : (data.gated ? 'auto' : null), readme });
      } catch (err) { sendJson(res, 500, { error: 'Failed to load details: ' + err.message }); }
    }
    // ══════════════════════════════════════════════════════════════
    // GET /api/huggingface/models-batch — enrich a list of models with
    // description + recommended GGUF size without N round-trips from the UI.
    // Accepts ?ids=a,b,c  (up to 50). Returns { [id]: { description, recommendedSize, totalSize, params } }.
    // ══════════════════════════════════════════════════════════════
    else if (req.method === 'GET' && url.pathname === '/api/huggingface/models-batch') {
      const rawIds = (url.searchParams.get('ids') || '').split(',').map(s => s.trim()).filter(Boolean);
      if (!rawIds.length) return sendJson(res, 400, { error: 'ids required' });
      const ids = rawIds.slice(0, 50);
      const fmt = (b) => !b ? '' : (b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.round(b / 1048576) + ' MB');

      const extract = async (modelId) => {
        try {
          const resp = await fetch(`https://huggingface.co/api/models/${modelId}?blobs=true`, { signal: AbortSignal.timeout(20000), headers: hfHeaders() });
          if (!resp.ok) return null;
          const data = await resp.json();
          const ggufs = (data.siblings || [])
            .filter(f => f.rfilename?.toLowerCase().endsWith('.gguf'))
            .filter(f => !/(imatrix|mmproj)/i.test(f.rfilename))
            .filter(f => !/-\d{5}-of-\d{5}/.test(f.rfilename))
            .map(f => ({ file: f.rfilename, bytes: f.size || 0 }))
            .sort((a, b) => a.bytes - b.bytes);
          const recommended = ggufs.find(f => /q4_k_m/i.test(f.file)) || ggufs.find(f => /q4/i.test(f.file)) || ggufs[0] || null;
          const totalBytes = ggufs.reduce((s, f) => s + (f.bytes || 0), 0);

          // Description: cardData → README first real prose paragraph.
          const stripHtml = (s) => String(s || '')
            .replace(/<\s*(img|br|hr|input|link|meta|a)\b[^>]*>/gi, ' ')
            .replace(/<[^>]*>/g, ' ')
            .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
            .replace(/\s+/g, ' ')
            .trim();
          const isRealProse = (s) => {
            const clean = stripHtml(s);
            if (clean.length < 15) return false; // relaxed: short but valid descriptions are OK
            const letters = (clean.match(/[A-Za-z]/g) || []).length;
            if (letters / clean.length < 0.50) return false; // relaxed: more tolerant of mixed content
            if (/^\s*#{1,6}\s/.test(s)) return false;
            if (/^\s*\|/.test(s)) return false;
            if (clean.startsWith('```')) return false;
            if (clean.startsWith('/*') || clean.startsWith('*') && clean.includes('*/')) return false;
            if (/\b(border|margin|padding|display|width|height|color|font|background|overflow|position)\s*[:=]/i.test(clean)) return false;
            if (/\{[^}]*\}/.test(clean) && letters / clean.length < 0.4) return false; // relaxed
            if ((clean.match(/https?:\/\//g) || []).length > 3) return false; // relaxed: allow a few links
            const pipeCount = (clean.match(/\|/g) || []).length;
            if (pipeCount >= 4) return false; // relaxed: allow a small table
            const boldMatches = (clean.match(/\*\*[^*]+\*\*/g) || []);
            if (boldMatches.length >= 3 && boldMatches.join('').length / clean.length > 0.5) return false; // relaxed
            return true;
          };

          // LM Studio style: grab the first meaningful sentence from the README.
          // stripHtml collapses newlines, so work with the collapsed text directly.
          const extractFirstSentence = (text) => {
            // Work on the raw text to preserve paragraph structure.
            // Strip frontmatter, then find the first real prose paragraph.
            const body = text.replace(/^---[\s\S]*?---\n?/, '');
            const paragraphs = body.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
            for (const p of paragraphs) {
              // Skip markdown headers (they're titles, not descriptions)
              if (/^#{1,6}\s/.test(p)) continue;
              const clean = stripHtml(p);
              if (clean.length < 30) continue;
              // Skip badge/metadata lines
              if (/^(Hugging Face|GitHub|License|Model type|Language|License|\|)/i.test(clean)) continue;
              // Skip lines that are just a repo name
              if (/^[\w\-\.]+(GGUF|gguf|QAT|qat|it|Instruct)?[\s\-]*$/.test(clean)) continue;
              // This is a real prose paragraph
              return clean.slice(0, 300);
            }
            // Fallback: first 300 chars of fully cleaned text
            return stripHtml(text).trim().slice(0, 300);
          };

          let description = '';
          const cand = data.cardData?.description || data.cardData?.summary;
          if (cand) description = stripHtml(cand).slice(0, 300);
          if (!description) {
            try {
              const md = await fetch(`https://huggingface.co/${modelId}/raw/main/README.md`, { signal: AbortSignal.timeout(10000), headers: hfHeaders() });
              if (md.ok) {
                const text = await md.text();
                const body = text.replace(/^---[\s\S]*?---/, '');
                description = extractFirstSentence(body);
              }
            } catch {}
          }
          // GGUF repos are often just quantized weights with no model card.
          // Follow the base_model link to get the real description (LM Studio style).
          if (!description) {
            const baseModel = data.cardData?.base_model;
            const baseId = Array.isArray(baseModel) ? baseModel[0] : (typeof baseModel === 'string' ? baseModel : null);
            if (baseId) {
              try {
                const baseMd = await fetch(`https://huggingface.co/${baseId}/raw/main/README.md`, { signal: AbortSignal.timeout(10000), headers: hfHeaders() });
                if (baseMd.ok) {
                  const baseText = await baseMd.text();
                  const baseBody = baseText.replace(/^---[\s\S]*?---/, '');
                  description = extractFirstSentence(baseBody);
                }
              } catch {}
            }
          }

          // Params from repo name (e.g. 8B, 70B, 0.5B)
          const repoName = modelId.split('/').pop() || '';
          const pm = repoName.match(/(\d+(?:\.\d+)?)\s*[BbMm]\b/) || modelId.match(/(\d+(?:\.\d+)?)[BbMm](?![a-z])/);
          const params = pm ? pm[0].toUpperCase().replace(/\s+/g, '') : '';

          return {
            description: description || '',
            recommendedSize: recommended ? fmt(recommended.bytes) : '',
            totalSize: totalBytes ? fmt(totalBytes) : '',
            params,
          };
        } catch { return null; }
      };

      // Fetch in parallel with a small concurrency cap to avoid hammering HF.
      const results = {};
      const queue = [...ids];
      const workers = Array.from({ length: Math.min(6, ids.length) }, async () => {
        while (queue.length) {
          const id = queue.shift();
          if (!id) break;
          const r = await extract(id);
          if (r) results[id] = r;
        }
      });
      await Promise.all(workers);

      sendJson(res, 200, { models: results, fetched: Object.keys(results).length, requested: ids.length });
    }
    // ══════════════════════════════════════════════════════════════
    // POST /api/model/download
    // ══════════════════════════════════════════════════════════════
    else if (req.method === 'POST' && url.pathname === '/api/model/download') {
      const body = await readBody(req, 4096);
      let payload;
      try { payload = JSON.parse(body); } catch { return sendJson(res, 400, { error: 'expected JSON' }); }
      if (!payload?.modelId) return sendJson(res, 400, { error: 'modelId required' });
      const resume = payload.resume === true;
      let state = null;
      try {
        const modelDir = join(DATA_DIR, 'models');
        mkdirSync(modelDir, { recursive: true });
        const filesResp = await fetch(`https://huggingface.co/api/models/${payload.modelId}?blobs=true`, { signal: AbortSignal.timeout(30000), headers: hfHeaders() });
        if (!filesResp.ok) throw new Error('Failed to list files');
        const filesData = await filesResp.json();
        const siblings = filesData.siblings || [];
        // Keep only real single-file GGUF weights — drop vision-encoder sidecars
        // (mmproj/imatrix) and sharded multi-part files (-NNNNN-of-MMMMM), which the
        // local loader can't use as a standalone model.
        const ggufFiles = siblings
          .filter(f => f.rfilename?.toLowerCase().endsWith('.gguf'))
          .filter(f => !/(imatrix|mmproj)/i.test(f.rfilename))
          .filter(f => !/-\d{5}-of-\d{5}/.test(f.rfilename));
        if (ggufFiles.length === 0) return sendJson(res, 404, { error: 'No GGUF file found' });
        const preferred = payload.fileName ? ggufFiles.find(f => f.rfilename === payload.fileName) : null;
        const ggufFile = preferred || ggufFiles.find(f => /q4_k_m/i.test(f.rfilename)) || ggufFiles[0];

        const repoName = payload.modelId.replace(/[\\/]/g, '__');
        const subDir = join(modelDir, repoName);
        mkdirSync(subDir, { recursive: true });
        const safeName = ggufFile.rfilename.replace(/[\\/]/g, '__');
        const finalPath = join(subDir, safeName);
        const partPath = finalPath + '.part';

        let startByte = 0;
        if (resume && existsSync(partPath)) startByte = statSync(partPath).size;

        const controller = new AbortController();
        state = { controller, modelId: payload.modelId, file: ggufFile.rfilename, partPath, finalPath, received: startByte, total: 0, paused: false, cancelled: false };
        activeDownloads.set(payload.modelId, state);

        // Use the shared HF headers so a saved token is sent — gated repos 401
        // otherwise. Encode each path segment separately (a whole-path encodeURIComponent
        // would turn '/' into %2F and break nested file paths).
        const headers = hfHeaders();
        if (startByte > 0) headers['Range'] = `bytes=${startByte}-`;
        const encSeg = (s) => s.split('/').map(encodeURIComponent).join('/');
        const downloadUrl = `https://huggingface.co/${encSeg(payload.modelId)}/resolve/main/${encSeg(ggufFile.rfilename)}`;
        const fileResp = await fetch(downloadUrl, { signal: controller.signal, headers });
        if (!fileResp.ok && fileResp.status !== 206) throw new Error('Download failed: ' + fileResp.status);
        if (startByte > 0 && fileResp.status === 200) { startByte = 0; state.received = 0; }
        const contentLength = parseInt(fileResp.headers.get('content-length') || '0', 10);
        state.total = startByte + contentLength;

        broadcast({ type: 'downloadStart', modelId: payload.modelId, file: ggufFile.rfilename, total: state.total, resumed: startByte > 0 });

        const ws = createWriteStream(partPath, { flags: startByte > 0 ? 'a' : 'w' });
        const reader = fileResp.body.getReader();
        let lastSent = Date.now();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            ws.write(Buffer.from(value));
            state.received += value.length;
            const now = Date.now();
            if (now - lastSent >= 400) {
              lastSent = now;
              broadcast({ type: 'downloadProgress', modelId: payload.modelId, received: state.received, total: state.total, percent: state.total > 0 ? Math.round((state.received / state.total) * 100) : null });
            }
          }
          ws.end();
          await new Promise((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); });
          renameSync(partPath, finalPath);
          activeDownloads.delete(payload.modelId);
          broadcast({ type: 'downloadDone', modelId: payload.modelId, file: ggufFile.rfilename });

          try {
            const manifestPath = join(modelDir, 'installed.json');
            let manifest = {};
            try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch {}
            manifest[payload.modelId] = manifest[payload.modelId] || [];
            const relPath = `${repoName}/${safeName}`;
            if (!manifest[payload.modelId].includes(relPath)) manifest[payload.modelId].push(relPath);
            writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
          } catch {}

          try {
            const b = await getBackend();
            if (b) {
              // Force a cache refresh so the freshly downloaded model shows up immediately
              // (the 5s listModels cache would otherwise hide it briefly).
              b.listModels(true);
              if (!b.isRunning()) await b.start(`${repoName}/${safeName}`);
            }
          } catch {}
          sendJson(res, 200, { success: true, path: finalPath, file: ggufFile.rfilename });
        } catch (streamErr) {
          ws.destroy();
          if (state.cancelled) { try { unlinkSync(partPath); } catch {} cleanupEmptyModelDir(subDir); activeDownloads.delete(payload.modelId); broadcast({ type: 'downloadCancelled', modelId: payload.modelId }); return sendJson(res, 200, { cancelled: true }); }
          if (state.paused) { broadcast({ type: 'downloadPaused', modelId: payload.modelId, received: state.received, total: state.total }); return sendJson(res, 200, { paused: true, received: state.received }); }
          try { unlinkSync(partPath); } catch {}
          cleanupEmptyModelDir(subDir);
          activeDownloads.delete(payload.modelId);
          throw streamErr;
        }
      } catch (err) {
        console.error('[download] Error:', err);
        if (state) activeDownloads.delete(payload.modelId);
        broadcast({ type: 'downloadError', modelId: payload.modelId, error: err?.message || String(err) });
        sendJson(res, 500, { error: 'Failed to download: ' + (err?.message || String(err)) });
      }
    }
    else if (req.method === 'POST' && url.pathname === '/api/model/download/pause') {
      const body = await readBody(req);
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch {}
      const state = payload.modelId ? activeDownloads.get(payload.modelId) : activeDownloads.values().next().value;
      if (!state) return sendJson(res, 404, { error: 'no active download' });
      state.paused = true;
      state.controller.abort();
      sendJson(res, 200, { ok: true });
    }
    else if (req.method === 'POST' && url.pathname === '/api/model/download/cancel') {
      const body = await readBody(req);
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch {}
      const state = payload.modelId ? activeDownloads.get(payload.modelId) : activeDownloads.values().next().value;
      if (!state) return sendJson(res, 404, { error: 'no active download' });
      state.cancelled = true;
      state.controller.abort();
      sendJson(res, 200, { ok: true });
    }
    else if (req.method === 'GET' && url.pathname === '/api/hf-token') {
      sendJson(res, 200, { hasToken: !!getHfToken() });
    }
    else if (req.method === 'POST' && url.pathname === '/api/hf-token') {
      const body = await readBody(req);
      let payload;
      try { payload = JSON.parse(body); } catch { return sendJson(res, 400, { error: 'expected JSON' }); }
      const token = String(payload?.token || '').trim();
      if (!token) return sendJson(res, 400, { error: 'token required' });
      if (!/^hf_[A-Za-z0-9_-]{20,}$/.test(token)) return sendJson(res, 400, { error: 'HF tokens start with hf_' });
      try { writeFileSync(HF_TOKEN_FILE, token, { mode: 0o600 }); sendJson(res, 200, { ok: true }); } catch (err) { sendJson(res, 500, { error: 'Could not save: ' + err.message }); }
    }
    else if (req.method === 'DELETE' && url.pathname === '/api/hf-token') {
      try { unlinkSync(HF_TOKEN_FILE); } catch {}
      sendJson(res, 200, { ok: true });
    }
    else if (req.method === 'GET' && url.pathname === '/api/backend') {
      const b = await getBackend();
      sendJson(res, 200, b ? b.status() : { state: 'error', models: [] });
    }
    else if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      // Graceful shutdown triggered by the in-app close button.
      // 1) Save the conversation so it survives the next launch.
      // 2) Respond to the client so the browser can close cleanly.
      // 3) Kill the browser process (find it by --user-data-dir profile path).
      // 4) Stop the llama-server backend.
      // 5) End all SSE connections and exit.
      console.log('[shutdown] close button triggered — shutting down');
      saveCurrentConversation();
      sendJson(res, 200, { ok: true });

      // Kill the browser process that was launched with --user-data-dir=$HOME/.ismini-browser
      // This is the most reliable way to close the --app window from the server side.
      try {
        const { execSync } = await import('node:child_process');
        const profileDir = join(homedir(), '.ismini-browser');
        // Find browser processes using our dedicated profile
        const pids = execSync(`pgrep -f "--user-data-dir=${profileDir}" 2>/dev/null || true`, { encoding: 'utf8' }).trim();
        if (pids) {
          for (const pid of pids.split('\n')) {
            const p = Number(pid);
            if (p > 0) {
              try { process.kill(p, 'SIGTERM'); console.log(`[shutdown] killed browser process ${p}`); } catch {}
            }
          }
        }
      } catch (e) { console.error('[shutdown] could not kill browser:', e.message); }

      // Give the browser a moment to close, then shut down the server
      setTimeout(async () => {
        await _killBackend();
        for (const res of clients) { try { res.end(); } catch {} }
        console.log('[shutdown] exiting');
        process.exit(0);
      }, 1500);
    }
    else {
      sendJson(res, 404, { error: 'not found' });
    }
  } catch (err) {
    try { sendJson(res, err?.statusCode || 500, { error: err?.message || String(err) }); } catch {}
  }
});

server.listen(PORT, HOST, () => {
  console.log(`ismini web UI → http://${HOST}:${PORT}`);
  console.log(`model endpoint → http://localhost:${config.llamaCpp?.port || 8080}`);
});

{
  const b = await getBackend();
  if (b) {
    b.onStateChange = (state, extra = {}) => {
      console.log(`[web] backend → ${state}${extra.model ? ' (' + extra.model + ')' : ''}`);
      // Surface WHY the engine stopped (bad flag, OOM, missing lib) so the user sees
      // the reason instead of a bare "The engine stopped."
      if (state === 'error' && extra.error) console.error('[web] backend error detail:', extra.error);
      broadcast({ type: 'backend', state, model: extra.model || b.currentModel || null, error: extra.error || null });
    };
    b.start().then(ok => { if (ok) console.log('[web] llama.cpp backend is up'); else console.log('[web] no model yet'); }).catch(err => console.error('[web] backend start failed:', err.message));
  }
}

// ── Clean shutdown: ALWAYS kill our bundled llama-server child on exit ──────
// If we die without killing it, the model process gets reparented to systemd
// and keeps holding the model in GPU/RAM forever (an orphan). The uninstall
// scripts also kill it as a safety net, but this is the primary, immediate fix:
// whenever the node server exits for ANY reason (SIGINT, SIGTERM, crash, or the
// uninstall endpoint's process.exit), the model process dies with it.
let _shuttingDown = false;
async function _killBackend() {
  if (_shuttingDown) return;
  _shuttingDown = true;
  try { const b = await getBackend(); if (b && b.isRunning()) { console.log('[web] stopping llama-server on exit…'); await b.stop(); } } catch {}
}
process.on('unhandledRejection', (err) => { console.error('[ismini] unhandled rejection:', err?.stack || err); });
process.on('SIGINT', () => { console.log('\nbye!'); saveCurrentConversation(); _killBackend().finally(() => { for (const res of clients) { try { res.end(); } catch {} } process.exit(0); }); });
process.on('SIGTERM', () => { console.log('\nterminated'); saveCurrentConversation(); _killBackend().finally(() => process.exit(0)); });
process.on('exit', () => { try { const b = globalThis.__isminiBackend; if (b?.child && !b.child.killed) { try { b.child.kill('SIGKILL'); } catch {} } } catch {} });
server.on('error', (err) => { if (err.code === 'EADDRINUSE') { console.error(`Port ${PORT} is already in use.`); process.exit(1); } throw err; });