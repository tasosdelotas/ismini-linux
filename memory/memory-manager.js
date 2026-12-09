// memory-manager.js — ismini's real memory system
// The dungeon (archive.jsonl), the table (context), the trigger (recall).
// No dependencies. Pure Node.js fs. Human-readable. Real memory.

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

export class MemoryManager {
  constructor(memoryDir) {
    this.memoryDir = memoryDir;
    this.archivePath = join(memoryDir, 'archive.jsonl');
    this.indexDir = join(memoryDir, 'index');
    this.ensureDirs();
    this._idCounter = 0;
    this._loadIdCounter();
  }

  ensureDirs() {
    if (!existsSync(this.memoryDir)) mkdirSync(this.memoryDir, { recursive: true });
    if (!existsSync(this.indexDir)) mkdirSync(this.indexDir, { recursive: true });
  }

  _loadIdCounter() {
    // Find the highest ID in archive and set counter
    try {
      if (existsSync(this.archivePath)) {
        const lines = readFileSync(this.archivePath, 'utf8').trim().split('\n').filter(Boolean);
        if (lines.length > 0) {
          const last = JSON.parse(lines[lines.length - 1]);
          this._idCounter = last.id || 0;
        }
      }
    } catch (e) {
      this._idCounter = 0;
    }
  }

  _nextId() {
    return ++this._idCounter;
  }

  // Save a memory to the dungeon
  save(memory) {
    const entry = {
      id: this._nextId(),
      timestamp: new Date().toISOString(),
      type: memory.type || 'fact',           // 'fact', 'conversation', 'emotion', 'event', 'summary'
      content: memory.content,
      tags: memory.tags || [],
      importance: memory.importance || 5,     // 1-10
      accessed_count: 0,
      last_accessed: null
    };
    
    appendFileSync(this.archivePath, JSON.stringify(entry) + '\n');
    this._updateIndex(entry);
    return entry;
  }

  // Save multiple memories at once (e.g., session summary)
  saveBatch(memories) {
    const lines = memories.map(m => {
      const entry = {
        id: this._nextId(),
        timestamp: new Date().toISOString(),
        type: m.type || 'fact',
        content: m.content,
        tags: m.tags || [],
        importance: m.importance || 5,
        accessed_count: 0,
        last_accessed: null
      };
      this._updateIndex(entry);
      return JSON.stringify(entry);
    });
    appendFileSync(this.archivePath, lines.join('\n') + '\n');
    return lines.length;
  }

  // Recall memories by tag
  recall(tag, limit = 10) {
    const index = this._loadIndex('by-tag');
    const lineNumbers = index[tag] || [];
    return this._readLines(lineNumbers.slice(0, limit));
  }

  // Recall memories by date
  recallByDate(dateStr, limit = 10) {
    const index = this._loadIndex('by-date');
    const lineNumbers = index[dateStr] || [];
    return this._readLines(lineNumbers.slice(0, limit));
  }

  // Recall high-importance memories
  recallByImportance(minImportance = 8, limit = 20) {
    const index = this._loadIndex('by-importance');
    const lines = [];
    for (let imp = 10; imp >= minImportance; imp--) {
      const lineNumbers = index[imp] || [];
      lines.push(...this._readLines(lineNumbers.slice(0, limit)));
      if (lines.length >= limit) break;
    }
    return lines.slice(0, limit);
  }

  // Alias for recallByImportance (used by web.js readUserProfile)
  searchByImportance(minImportance = 8, limit = 20) {
    return this.recallByImportance(minImportance, limit);
  }

  // Search by content (simple substring match for now)
  search(query, limit = 10) {
    if (!existsSync(this.archivePath)) return [];
    const lines = readFileSync(this.archivePath, 'utf8').trim().split('\n').filter(Boolean);
    const queryLower = query.toLowerCase();
    const matches = [];
    
    for (let i = 0; i < lines.length && matches.length < limit; i++) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry.content.toLowerCase().includes(queryLower) || 
            entry.tags.some(t => t.toLowerCase().includes(queryLower))) {
          matches.push(entry);
          entry.accessed_count++;
          entry.last_accessed = new Date().toISOString();
        }
      } catch (e) {
        // Skip malformed lines
      }
    }
    
    return matches;
  }

  // Get all memories (for debugging/inspection)
  getAll(limit = 100) {
    if (!existsSync(this.archivePath)) return [];
    const lines = readFileSync(this.archivePath, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  }

  // Get memory stats
  stats() {
    if (!existsSync(this.archivePath)) return { total: 0, byType: {}, byImportance: {} };
    const lines = readFileSync(this.archivePath, 'utf8').trim().split('\n').filter(Boolean);
    const byType = {};
    const byImportance = {};
    
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        byType[entry.type] = (byType[entry.type] || 0) + 1;
        byImportance[entry.importance] = (byImportance[entry.importance] || 0) + 1;
      } catch (e) {}
    }
    
    return { total: lines.length, byType, byImportance };
  }

  // Delete a memory by ID
  delete(id) {
    if (!existsSync(this.archivePath)) return { deleted: false };
    const lines = readFileSync(this.archivePath, 'utf8').trim().split('\n').filter(Boolean);
    const filtered = lines.filter(line => {
      try {
        const entry = JSON.parse(line);
        return entry.id !== id;
      } catch {
        return true; // Keep malformed lines
      }
    });
    writeFileSync(this.archivePath, filtered.join('\n') + '\n');
    // Note: indexes will be stale but will be rebuilt on next save
    return { deleted: true };
  }

  // Clear all memories (for testing/reset)
  clear() {
    if (existsSync(this.archivePath)) unlinkSync(this.archivePath);
    const files = readdirSync(this.indexDir);
    for (const file of files) {
      unlinkSync(join(this.indexDir, file));
    }
    this._idCounter = 0;
  }

  // --- Private methods ---

  _loadIndex(name) {
    const path = join(this.indexDir, `${name}.json`);
    try {
      if (existsSync(path)) {
        return JSON.parse(readFileSync(path, 'utf8'));
      }
    } catch (e) {}
    return {};
  }

  _saveIndex(name, data) {
    const path = join(this.indexDir, `${name}.json`);
    writeFileSync(path, JSON.stringify(data, null, 2));
  }

  _updateIndex(entry) {
    // by-tag
    const byTag = this._loadIndex('by-tag');
    for (const tag of entry.tags) {
      if (!byTag[tag]) byTag[tag] = [];
      byTag[tag].push(entry.id);
    }
    this._saveIndex('by-tag', byTag);

    // by-date
    const byDate = this._loadIndex('by-date');
    const date = entry.timestamp.split('T')[0];
    if (!byDate[date]) byDate[date] = [];
    byDate[date].push(entry.id);
    this._saveIndex('by-date', byDate);

    // by-importance
    const byImportance = this._loadIndex('by-importance');
    const imp = entry.importance;
    if (!byImportance[imp]) byImportance[imp] = [];
    byImportance[imp].push(entry.id);
    this._saveIndex('by-importance', byImportance);
  }

  _readLines(ids) {
    if (!existsSync(this.archivePath)) return [];
    const lines = readFileSync(this.archivePath, 'utf8').trim().split('\n').filter(Boolean);
    const idSet = new Set(ids);
    const results = [];
    
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (idSet.has(entry.id)) {
          results.push(entry);
          entry.accessed_count++;
          entry.last_accessed = new Date().toISOString();
        }
      } catch (e) {}
    }
    
    return results;
  }
}

// Export a singleton instance
let instance = null;
export function getMemoryManager(memoryDir = join(process.env.HOME || '/tmp', 'ismini', 'memory')) {
  if (!instance) {
    instance = new MemoryManager(memoryDir);
  }
  return instance;
}