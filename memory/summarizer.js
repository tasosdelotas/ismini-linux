// ============================================================
// memory/summarizer.js — "Memory Forever" safety net
// The summarize-every-turn background loop.
//
// Runs AFTER ismini's response (zero latency on her replies).
// Catches durable facts she MISSED to save via memory_add.
// She remains the primary memory keeper; this is the safety net.
//
// Two categories of facts:
//   1. Personal facts — identity, family, hardware, preferences
//   2. Technical discoveries — findings, decisions, fixes, root causes
// ============================================================

import { existsSync, readFileSync, appendFileSync } from 'fs';
import { join } from 'path';

// ------------------------------------------------------------
// 1. GATE — does the message LOOK like it contains a fact?
// Regex-only, free. No LLM call for "hi" or "what's the weather".
// ------------------------------------------------------------

// Personal fact patterns (identity, family, hardware, preferences)
const PERSONAL_PATTERNS = [
  // "my name is", "I'm called", "call me"
  /\b(my name is|i'?m called|call me|they call me)\b/i,
  // "I live in", "I'm from", location
  /\b(i live in|i'?m from|i live (?:near|in)|we live in|my (?:wife|husband|partner|daughter|son|mom|dad|sister|brother) is)\b/i,
  // family / pets
  /\b(my wife|my husband|my daughter|my son|my mother|my father|my grandma|my dog|my cat|my pet|i have (?:two|three|four|a|one|\d+)\s+(?:daughters?|sons?|girls?|boys?|dogs?|cats?|pets?|granddaughters?|grandchildren?))\b/i,
  // hardware / setup
  /\b(my pc|my server|my mini pc|my setup|running (?:ubuntu|kubuntu|debian|fedora|arch|windows|macos))\b/i,
  // preferences / habits
  /\b(i (?:like|love|prefer|hate|always|never)|i'?m working on|i use|i prefer)\b/i,
  // "remember that..."
  /\b(remember (?:that|this)|don'?t forget|note that|keep in mind)\b/i,
];

// Technical discovery patterns — findings, decisions, fixes, root causes
const TECHNICAL_PATTERNS = [
  // Root cause / discovery language
  /\b(the (?:issue|problem|bug|root cause|reason|cause) (?:was|is|turned out to be))\b/i,
  /\b(it (?:turned out|was|turned out to be))\b/i,
  /\b(we found|found that|discovered|the fix (?:is|was)|solved (?:it|by))\b/i,
  /\b(the solution (?:is|was)|resolved (?:by|with)|fixed (?:by|with))\b/i,
  /\b(caused by|due to|because of|the culprit)\b/i,
  /\b(worked|working now|fixed|resolved|solved)\b/i,
  // Configuration / system findings
  /\b(disabled|enabled|configured|set up|installed|uninstalled)\b.*\b(to fix|to solve|to resolve|for the)\b/i,
  /\b(systemd|service|daemon|script|config|setting|registry|cron|timer)\b.*\b(fix|solve|resolve|issue|problem|bug)\b/i,
  // Investigation conclusions
  /\b(after (?:investigating|checking|debugging|testing)|the investigation|after (?:running|testing))\b/i,
  /\b(logs? (?:showed|show|revealed)|the log (?:said|showed))\b/i,
  /\b(the (?:error|exception|failure) (?:was|is|came from))\b/i,
  // Hardware / system specific
  /\b(power|reboot|shutdown|boot|kernel|driver|hardware|firmware|bios|uefi)\b.*\b(issue|problem|fix|solution|cause)\b/i,
  /\b(unattended|upgrade|update|patch)\b.*\b(caused|triggered|led to|resulted in)\b/i,
];

function isDurableFact(userMessage) {
  // Skip if message is too short to contain a fact
  if (userMessage.trim().split(/\s+/).length < 3) return false;
  
  // Check personal patterns
  if (PERSONAL_PATTERNS.some(rx => rx.test(userMessage))) return true;
  
  // Check technical discovery patterns
  if (TECHNICAL_PATTERNS.some(rx => rx.test(userMessage))) return true;
  
  return false;
}

// ------------------------------------------------------------
// 2. EXTRACT — pull the fact out via the LLM.
// One cheap call at temp 0.1 — classification, not creative.
// ------------------------------------------------------------

const EXTRACT_PROMPT = `You are a fact extractor for Ismini's memory system.

Given the user's message, extract any DURABLE facts worth remembering across sessions. 

A fact is durable if it's about:
- identity (name, age, location, job)
- family, pets, relationships
- hardware, OS, setup, configuration
- preferences, habits, ongoing projects
- TECHNICAL DISCOVERIES: root causes, fixes, solutions, investigation findings, system behaviors, configuration decisions

Return ONLY a JSON array. Each entry: { "text": "<the fact, one sentence, third person>", "tags": ["<topic>", "<topic>"], "importance": <1-10> }

Use importance 8-10 for:
- Identity/family/hardware/preference facts
- Critical technical discoveries (root causes, permanent fixes, system behaviors)

Use 1-7 for:
- Transient working notes
- Temporary workarounds
- Minor observations

If there are no durable facts, return [].

Message:
"""
{message}
"""`;

async function extractFacts(userMessage, llmCall) {
  const prompt = EXTRACT_PROMPT.replace('{message}', userMessage);
  const raw = await llmCall(prompt, { maxTokens: 400, temperature: 0.1 });
  // Parse the JSON array out of the LLM's response
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const facts = JSON.parse(match[0]);
    return facts.filter(f =>
      typeof f.text === 'string' && f.text.trim().length > 3 &&
      Array.isArray(f.tags) && typeof f.importance === 'number'
    );
  } catch {
    return []; // malformed — log it, don't crash
  }
}

// ------------------------------------------------------------
// 3. DEDUP — fuzzy match against existing archive entries.
// Jaccard similarity > 0.72 = duplicate, skip.
// ------------------------------------------------------------

function tokenize(text) {
  return new Set(
    text.toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(/\s+/)
      .filter(w => w.length > 2)
  );
}

function similarity(a, b) {
  const ta = tokenize(a), tb = tokenize(b);
  let overlap = 0;
  for (const w of ta) if (tb.has(w)) overlap++;
  const union = new Set([...ta, ...tb]).size;
  return union === 0 ? 0 : overlap / union;
}

function isDuplicate(candidate, archiveEntries) {
  return archiveEntries.some(entry => similarity(candidate.text, entry.content) > 0.72);
}

// ------------------------------------------------------------
// 4. APPEND — write to archive.jsonl (append-only, never touch)
// ------------------------------------------------------------

function appendToArchive(facts, memory) {
  const now = new Date().toISOString();
  let saved = 0;
  for (const f of facts) {
    try {
      memory.save({
        type: 'fact',
        content: f.text,
        tags: f.tags,
        importance: f.importance,
      });
      saved++;
    } catch (e) {
      // Log but don't crash
      console.error(`[summarizer] save failed: ${e.message}`);
    }
  }
  return saved;
}

// ------------------------------------------------------------
// 5. THE MAIN LOOP — call this AFTER ismini's response.
// ------------------------------------------------------------

async function summarizeTurn(userMessage, memory, llmCall) {
  // Step 1: gate
  if (!isDurableFact(userMessage)) {
    return { saved: 0, reason: 'not-durable' };
  }

  // Step 2: extract
  const facts = await extractFacts(userMessage, llmCall);
  if (facts.length === 0) {
    return { saved: 0, reason: 'no-facts-found' };
  }

  // Step 3: dedup against existing archive
  const archive = memory.getAll(500); // last 500 entries
  const fresh = facts.filter(f => !isDuplicate(f, archive));
  if (fresh.length === 0) {
    return { saved: 0, reason: 'all-duplicates' };
  }

  // Step 4: append
  const count = appendToArchive(fresh, memory);
  return { saved: count, facts: fresh };
}

export { summarizeTurn, isDurableFact, extractFacts, isDuplicate, appendToArchive };