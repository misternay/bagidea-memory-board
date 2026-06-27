// plugins/memory-board/index.js
// Memory Board — Shared knowledge base for BagIdea Office agents
// Spec v2.0 — rebuild
"use strict";

var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var url = require("url");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

var VALID_TYPES = ["fact", "decision", "feedback", "context", "preference", "incident", "note"];
var MAX_ENTRIES = 10000;
var MAX_CONTENT_LENGTH = 2000;
var MAX_TAGS = 10;
var MAX_SOURCE_LENGTH = 200;
var DEBOUNCE_MS = 500;
var EDIT_WINDOW_MS = 3600000; // 1 hour
var JOURNAL_WARN_LINES = 50000;
var DIRECTOR_AGENTS = ["main", "ceo"];

// ---------------------------------------------------------------------------
// MemoryStore — Map-based, journal-backed, debounced persistence
// ---------------------------------------------------------------------------

function MemoryStore(dataDir, log) {
  this._dataDir = dataDir;
  this._log = log;
  this._entries = new Map();
  this._saveTimer = null;
  this._dirty = false;
  this._journalLines = 0;
  this._journalWarned = false;
}

// ---- Bootstrap ----

MemoryStore.prototype.bootstrap = function () {
  var memPath = path.join(this._dataDir, "memories.json");
  var journalPath = path.join(this._dataDir, "journal.jsonl");
  var loaded = false;

  // Try memories.json first
  if (fs.existsSync(memPath)) {
    try {
      var raw = fs.readFileSync(memPath, "utf8");
      var data = JSON.parse(raw);
      if (data && Array.isArray(data.entries)) {
        for (var i = 0; i < data.entries.length; i++) {
          var e = data.entries[i];
          if (e && e.id) {
            normalizeEntry(e);
            this._entries.set(e.id, e);
          }
        }
        loaded = true;
        this._log("[memory-board] loaded " + this._entries.size + " entries from memories.json");
      }
    } catch (err) {
      this._log("[memory-board] memories.json corrupt: " + err.message + " — trying journal replay");
    }
  }

  // Fallback: replay journal
  if (!loaded && fs.existsSync(journalPath)) {
    try {
      var rawJournal = fs.readFileSync(journalPath, "utf8").trim();
      if (rawJournal) {
        var lines = rawJournal.split("\n");
        for (var j = 0; j < lines.length; j++) {
          this._replayLine(lines[j]);
        }
        this._journalLines = lines.length;
        this._log("[memory-board] replayed " + lines.length + " journal lines -> " + this._entries.size + " entries");
      }
    } catch (err) {
      this._log("[memory-board] journal replay failed: " + err.message);
    }
  }

  if (this._entries.size === 0) {
    this._log("[memory-board] fresh start — no entries");
  }
};

MemoryStore.prototype._replayLine = function (line) {
  if (!line) return;
  try {
    var mutation = JSON.parse(line);
    if (!mutation || !mutation.op) return;
    switch (mutation.op) {
      case "create":
        if (mutation.entry && mutation.entry.id) {
          normalizeEntry(mutation.entry);
          this._entries.set(mutation.entry.id, mutation.entry);
        }
        break;
      case "update":
        if (mutation.entry && mutation.entry.id && this._entries.has(mutation.entry.id)) {
          normalizeEntry(mutation.entry);
          this._entries.set(mutation.entry.id, mutation.entry);
        }
        break;
      case "delete":
        if (mutation.id) {
          var existing = this._entries.get(mutation.id);
          if (existing) {
            existing.deleted = true;
            existing.updatedAt = mutation.ts || new Date().toISOString();
            if (typeof existing.updatedAt === "number") {
              existing.updatedAt = new Date(existing.updatedAt).toISOString();
            }
          }
        }
        break;
    }
  } catch (_) { /* skip malformed */ }
};

// ---- Persistence ----

MemoryStore.prototype._appendJournal = function (mutation) {
  var journalPath = path.join(this._dataDir, "journal.jsonl");
  try {
    fs.appendFileSync(journalPath, JSON.stringify(mutation) + "\n", "utf8");
    this._journalLines++;
    // Rotation warning
    if (this._journalLines >= JOURNAL_WARN_LINES && !this._journalWarned) {
      this._journalWarned = true;
      this._log("[memory-board] WARNING: journal reached " + this._journalLines + " lines — consider compacting via snapshot");
    }
  } catch (err) {
    this._log("[memory-board] journal append error: " + err.message);
  }
};

MemoryStore.prototype._scheduleSave = function () {
  this._dirty = true;
  if (this._saveTimer) return;
  var self = this;
  this._saveTimer = setTimeout(function () {
    self._saveTimer = null;
    self._flush();
  }, DEBOUNCE_MS);
};

MemoryStore.prototype._flush = function () {
  if (!this._dirty) return;
  var memPath = path.join(this._dataDir, "memories.json");

  var entries = [];
  var iter = this._entries.values();
  var entry = iter.next();
  while (!entry.done) {
    entries.push(entry.value);
    entry = iter.next();
  }

  var data = { entries: entries, savedAt: new Date().toISOString() };
  try {
    var tmpPath = memPath + ".tmp";
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmpPath, memPath);
    this._dirty = false;
  } catch (err) {
    this._log("[memory-board] flush error: " + err.message);
  }
};

MemoryStore.prototype.flush = function () {
  if (this._saveTimer) {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
  }
  this._flush();
};

// ---- ID Generation ----

MemoryStore.prototype._generateId = function () {
  return "mem_" + Date.now() + "_" + crypto.randomBytes(2).toString("hex");
};

// ---- Validation ----

MemoryStore.prototype._validate = function (args, isUpdate) {
  var errors = [];

  if (!isUpdate) {
    var type = args.type || "note";
    if (VALID_TYPES.indexOf(type) === -1) {
      errors.push("invalid type: \"" + type + "\" — must be one of: " + VALID_TYPES.join(", "));
    }
    if (!args.content) {
      errors.push("content is required");
    }
  } else {
    if (args.type && VALID_TYPES.indexOf(args.type) === -1) {
      errors.push("invalid type: \"" + args.type + "\" — must be one of: " + VALID_TYPES.join(", "));
    }
  }

  if (args.content && args.content.length > MAX_CONTENT_LENGTH) {
    errors.push("content too long: " + args.content.length + " chars (max " + MAX_CONTENT_LENGTH + ")");
  }
  if (args.tags) {
    if (!Array.isArray(args.tags)) {
      errors.push("tags must be an array");
    } else if (args.tags.length > MAX_TAGS) {
      errors.push("too many tags: " + args.tags.length + " (max " + MAX_TAGS + ")");
    }
  }
  if (args.source && args.source.length > MAX_SOURCE_LENGTH) {
    errors.push("source too long: " + args.source.length + " chars (max " + MAX_SOURCE_LENGTH + ")");
  }

  return errors;
};

// ---- Helpers ----

function isDirector(agent) {
  return DIRECTOR_AGENTS.indexOf(agent) !== -1;
}

function nowISO() {
  return new Date().toISOString();
}

/** Normalize a single entry so createdAt/updatedAt are always ISO strings. */
function normalizeEntry(e) {
  if (!e) return e;
  if (typeof e.createdAt === "number") {
    e.createdAt = new Date(e.createdAt).toISOString();
  }
  if (typeof e.updatedAt === "number") {
    e.updatedAt = new Date(e.updatedAt).toISOString();
  }
  return e;
}

/** Normalize an array of entries in-place and return it. */
function normalizeEntries(arr) {
  for (var i = 0; i < arr.length; i++) normalizeEntry(arr[i]);
  return arr;
}

/** Convert any timestamp (ISO string or epoch number) to a comparable number. */
function tsToNum(ts) {
  if (typeof ts === "number") return ts;
  return new Date(ts).getTime() || 0;
}

// ---- CRUD ----

/** Create a new memory entry. */
MemoryStore.prototype.create = function (args) {
  var errors = this._validate(args || {}, false);
  if (errors.length) return { ok: false, errors: errors };

  // Enforce max entries — prune before insert
  if (this._entries.size >= MAX_ENTRIES) {
    this._pruneOldest();
  }

  var now = nowISO();
  var entry = {
    id: this._generateId(),
    type: (args && args.type) || "note",
    content: args.content,
    tags: (args && Array.isArray(args.tags)) ? args.tags : [],
    agent: (args && args._agent) || "unknown",
    project: (args && args.project) || null,
    createdAt: now,
    updatedAt: now,
    verified: false,
    deleted: false,
    pinned: false,
  };

  if (args.source) entry.source = args.source;
  if (args.metadata) entry.metadata = args.metadata;

  this._entries.set(entry.id, entry);
  this._appendJournal({ op: "create", entry: entry, ts: now });
  this._scheduleSave();

  return { ok: true, id: entry.id, entry: entry };
};

/** Recall recent non-deleted entries with optional filters. */
MemoryStore.prototype.recall = function (args) {
  var limit = Math.min(args && args.limit ? parseInt(args.limit, 10) : 10, 100);
  if (isNaN(limit) || limit < 1) limit = 10;

  var all = this._nonDeleted();

  // Filter by type
  if (args && args.type) {
    all = all.filter(function (e) { return e.type === args.type; });
  }

  // Filter by project
  if (args && args.project) {
    all = all.filter(function (e) { return e.project === args.project; });
  }

  // Filter by tag
  if (args && args.tag) {
    all = all.filter(function (e) {
      return e.tags && e.tags.indexOf(args.tag) !== -1;
    });
  }

  // Sort by createdAt descending (newest first) — use tsToNum for safe cross-format comparison
  all.sort(function (a, b) { return tsToNum(b.createdAt) - tsToNum(a.createdAt); });

  var sliced = all.slice(0, limit);
  // Normalize output timestamps to ISO strings
  normalizeEntries(sliced);
  return { ok: true, count: sliced.length, total: all.length, entries: sliced };
};

/** Full-text search on content+tags. */
MemoryStore.prototype.search = function (args) {
  var query = (args && args.query) || "";
  if (!query.trim()) return { ok: false, error: "query is required" };

  var limit = Math.min(args && args.limit ? parseInt(args.limit, 10) : 20, 100);
  if (isNaN(limit) || limit < 1) limit = 20;

  var terms = query.toLowerCase().split(/\s+/).filter(Boolean);

  var all = this._nonDeleted();

  // Filter by type if provided
  if (args && args.type) {
    all = all.filter(function (e) { return e.type === args.type; });
  }

  // Filter by project if provided
  if (args && args.project) {
    all = all.filter(function (e) { return e.project === args.project; });
  }

  // Score and match
  var scored = [];
  for (var j = 0; j < all.length; j++) {
    var e = all[j];
    var score = 0;
    var contentLower = (e.content || "").toLowerCase();
    var tagsLower = (e.tags || []).join(" ").toLowerCase();

    for (var k = 0; k < terms.length; k++) {
      var term = terms[k];
      if (tagsLower.indexOf(term) !== -1) score += 3;
      if (contentLower.indexOf(term) !== -1) score += 1;
    }

    if (score > 0) scored.push({ entry: e, score: score });
  }

  scored.sort(function (a, b) {
    if (b.score !== a.score) return b.score - a.score;
    return tsToNum(b.entry.createdAt) - tsToNum(a.entry.createdAt);
  });

  var results = scored.slice(0, limit).map(function (s) { return s.entry; });
  // Normalize output timestamps to ISO strings
  normalizeEntries(results);
  return { ok: true, count: results.length, entries: results };
};

/** Soft-delete a memory by id. Director only. */
MemoryStore.prototype.forget = function (id, callerAgent) {
  if (!isDirector(callerAgent)) {
    return { ok: false, error: "forget requires Director role (main or ceo)" };
  }

  var entry = this._entries.get(id);
  if (!entry || entry.deleted) return { ok: false, error: "not found" };

  var now = nowISO();
  entry.deleted = true;
  entry.updatedAt = now;

  this._appendJournal({ op: "delete", id: id, ts: now });
  this._scheduleSave();

  return { ok: true, deleted: id };
};

/** Verify a memory entry. Director only. */
MemoryStore.prototype.verify = function (id, callerAgent) {
  if (!isDirector(callerAgent)) {
    return { ok: false, error: "verify requires Director role (main or ceo)" };
  }

  var entry = this._entries.get(id);
  if (!entry || entry.deleted) return { ok: false, error: "not found" };

  var now = nowISO();
  entry.verified = true;
  entry.updatedAt = now;

  this._appendJournal({ op: "update", entry: entry, ts: now });
  this._scheduleSave();

  return { ok: true, entry: entry };
};

/** Get statistics. */
MemoryStore.prototype.getStats = function (projectFilter) {
  var total = 0;
  var active = 0;
  var deleted = 0;
  var byType = {};
  var byAgent = {};
  var tagSet = {};
  var projectSet = {};
  var recentActivity = [];

  var iter = this._entries.values();
  var next = iter.next();
  while (!next.done) {
    var e = next.value;
    total++;

    // Project filter
    if (projectFilter && e.project !== projectFilter) {
      next = iter.next();
      continue;
    }

    if (e.deleted) {
      deleted++;
    } else {
      active++;
      byType[e.type] = (byType[e.type] || 0) + 1;
      byAgent[e.agent] = (byAgent[e.agent] || 0) + 1;

      if (e.tags) {
        for (var i = 0; i < e.tags.length; i++) {
          tagSet[e.tags[i]] = (tagSet[e.tags[i]] || 0) + 1;
        }
      }
      if (e.project) {
        projectSet[e.project] = (projectSet[e.project] || 0) + 1;
      }
    }
    next = iter.next();
  }

  // Build top tags array
  var tags = [];
  for (var t in tagSet) {
    if (tagSet.hasOwnProperty(t)) tags.push({ tag: t, count: tagSet[t] });
  }
  tags.sort(function (a, b) { return b.count - a.count; });

  // Build projects array
  var projects = [];
  for (var p in projectSet) {
    if (projectSet.hasOwnProperty(p)) projects.push({ project: p, count: projectSet[p] });
  }
  projects.sort(function (a, b) { return b.count - a.count; });

  // Recent activity: last 10 non-deleted entries
  var nonDel = this._nonDeleted();
  nonDel.sort(function (a, b) { return tsToNum(b.createdAt) - tsToNum(a.createdAt); });
  recentActivity = nonDel.slice(0, 10).map(function (e) {
    normalizeEntry(e);
    return { id: e.id, type: e.type, agent: e.agent, createdAt: e.createdAt };
  });

  return {
    total: total,
    active: active,
    deleted: deleted,
    byType: byType,
    byAgent: byAgent,
    tags: tags,
    projects: projects,
    recentActivity: recentActivity,
  };
};

// ---- Internal helpers ----

MemoryStore.prototype._nonDeleted = function () {
  var all = [];
  var iter = this._entries.values();
  var next = iter.next();
  while (!next.done) {
    if (!next.value.deleted) all.push(next.value);
    next = iter.next();
  }
  return all;
};

MemoryStore.prototype._pruneOldest = function () {
  // Collect non-pinned, non-deleted entries sorted oldest first
  var cands = [];
  var iter = this._entries.values();
  var next = iter.next();
  while (!next.done) {
    var e = next.value;
    if (!e.deleted && !e.pinned) cands.push(e);
    next = iter.next();
  }
  cands.sort(function (a, b) { return (a.createdAt < b.createdAt ? -1 : 1); });

  var excess = this._entries.size - MAX_ENTRIES + 1; // +1 to make room for the new entry
  var now = nowISO();
  var pruned = 0;

  for (var i = 0; i < excess && i < cands.length; i++) {
    cands[i].deleted = true;
    cands[i].updatedAt = now;
    this._appendJournal({ op: "delete", id: cands[i].id, ts: now });
    pruned++;
  }

  if (pruned > 0) {
    this._log("[memory-board] auto-pruned " + pruned + " oldest non-pinned entries (limit: " + MAX_ENTRIES + ")");
    this._scheduleSave();
  }
};

// ---------------------------------------------------------------------------
// Plugin factory — ctx injected by daemon/plugins.js
// ---------------------------------------------------------------------------

module.exports = function (ctx) {
  // Ensure data directory exists
  var dataDir = ctx.dataDir;
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  // Initialize store
  var store = new MemoryStore(dataDir, ctx.log);
  store.bootstrap();
  ctx.log("[memory-board] loaded — " + store._entries.size + " entries in store");

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function parseQuery(req) {
    var parsed = url.parse(req.url, true);
    return parsed.query || {};
  }

  function sendJSON(res, status, data) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  }

  // ---------------------------------------------------------------------------
  // onCommand — agent command interface (POST /plugin/memory-board/cmd)
  // ---------------------------------------------------------------------------

  function onCommand(cmd, args, reply) {
    try {
      // ── remember ────────────────────────────────────────────────────
      if (cmd === "remember") {
        var result = store.create(args || {});
        if (result.ok) {
          ctx.broadcast({
            type: "memory.created",
            plugin: "memory-board",
            entry: result.entry,
          });
        }
        return reply(result);
      }

      // ── recall ──────────────────────────────────────────────────────
      if (cmd === "recall") {
        return reply(store.recall(args || {}));
      }

      // ── search ──────────────────────────────────────────────────────
      if (cmd === "search") {
        return reply(store.search(args || {}));
      }

      // ── forget ──────────────────────────────────────────────────────
      if (cmd === "forget") {
        if (!args || !args.id) {
          return reply({ ok: false, error: "id is required" });
        }
        var callerAgent = (args && args._agent) || "unknown";
        var delResult = store.forget(args.id, callerAgent);
        if (delResult.ok) {
          ctx.broadcast({
            type: "memory.deleted",
            plugin: "memory-board",
            id: args.id,
          });
        }
        return reply(delResult);
      }

      // ── stats ───────────────────────────────────────────────────────
      if (cmd === "stats") {
        var projectFilter = (args && args.project) || null;
        return reply({ ok: true, stats: store.getStats(projectFilter) });
      }

      return reply({ ok: false, error: "unknown command: " + cmd });
    } catch (e) {
      ctx.log("[memory-board] onCommand error: " + e.message);
      return reply({ ok: false, error: e.message });
    }
  }

  // ---------------------------------------------------------------------------
  // Routes — only GET /memories for panel initial snapshot
  // POST /cmd is handled automatically by daemon via onCommand
  // ---------------------------------------------------------------------------

  var routes = {
    memories: function (req, res) {
      if (req.method !== "GET") {
        return sendJSON(res, 405, { ok: false, error: "method not allowed" });
      }

      var query = parseQuery(req);
      var recallResult = store.recall({ limit: 100 });
      var stats = store.getStats(query.project || null);

      return sendJSON(res, 200, {
        ok: true,
        entries: recallResult.entries,
        total: recallResult.total,
        stats: stats,
      });
    },
  };

  // ---------------------------------------------------------------------------
  // Return plugin interface
  // ---------------------------------------------------------------------------

  return {
    onCommand: onCommand,
    routes: routes,
    destroy: function () {
      store.flush();
      ctx.log("[memory-board] unloaded");
    },
  };
};
