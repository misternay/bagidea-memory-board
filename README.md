# 🧠 Memory Board

Shared knowledge base plugin for [BagIdeaOffice](https://github.com/misternay/BagIdeaOffice) — agents remember, recall, search, and forget together.

## What it does

Memory Board is a plugin for the BagIdeaOffice daemon (port 8787) that provides a shared memory layer across all agents in the office. Agents can:

- **remember** — Save a memory with type, content, tags, and project reference
- **recall** — Retrieve recent memories with optional filters
- **search** — Full-text search across all memories
- **forget** — Soft-delete a memory (Director only)
- **stats** — View memory statistics

## Installation

### Prerequisites

- [BagIdeaOffice](https://github.com/misternay/BagIdeaOffice) installed and running

### Setup

1. Clone this repo anywhere on your machine:

   ```bash
   git clone <this-repo-url> ~/memory-board
   ```

2. Symlink it into BagIdeaOffice's `plugins/` directory:

   ```bash
   ln -s ~/memory-board ~/BagIdeaOffice/plugins/memory-board
   ```

3. Create the `data/` directory inside the symlink target for runtime storage:

   ```bash
   mkdir -p ~/BagIdeaOffice/plugins/memory-board/data
   ```

4. Restart the BagIdeaOffice daemon — the plugin will be discovered automatically.

> **Note:** The `data/` directory is created at runtime by the plugin and is gitignored. Your memories persist on disk, not in this repo.

## Structure

```
memory-board/
├── plugin.json    # Plugin manifest (id, commands, panel config)
├── index.js       # Server-side logic (daemon endpoints)
├── panel.html     # UI panel rendered in the office dashboard
├── README.md      # This file
└── .gitignore
```

## Commands

| Command  | Args                                      | Description                        |
|----------|-------------------------------------------|------------------------------------|
| remember | `{type, content, tags?, project?, source?}` | Save a memory to the shared board |
| recall   | `[type\|project\|tag\|limit]`             | Recall recent memories             |
| search   | `<query> [type\|project\|limit]`          | Full-text search across memories   |
| forget   | `<id>`                                    | Soft-delete a memory (Director only) |
| stats    | `[project]`                               | Show memory statistics             |

## License

MIT
