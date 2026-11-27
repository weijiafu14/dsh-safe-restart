# dsh-safe-restart

[中文文档](./README.zh-CN.md)

**Zero-downtime canary preflight, turn-aware safe restart, and `ds-harness-remote`-verified auto-rollback skill for DeepSeek Harness (`dsh web`).**

When an AI agent restarts its own `dsh web` host with ad-hoc `kill` commands, three things routinely go wrong:
1. Killing the host mid-turn cuts off the agent's own response before it reaches the user;
2. Broken plugin builds or bad `cordis.patch.yml` edits crash on startup, stranding remote/mobile users on 5G (`ds-harness-remote` / `DSH Go`);
3. Naive `curl http://127.0.0.1:3080/` health checks get `401 Unauthorized` (missing the `303 See Other` -> `Set-Cookie` bootstrap flow) and trigger false-positive rollbacks.

`dsh-safe-restart` packages the entire cutover lifecycle into a **zero-dependency deterministic script** (`scripts/safe-restart.mjs`) plus an ironclad Agent SOP (`SKILL.md`).

---

## Key Capabilities

- **Instant Hot Discovery (Zero Initial Restart)**: Drop into `$DSH_HOME/skills/dsh-safe-restart` or `~/.agents/skills/dsh-safe-restart` — DSH's `chokidar` watcher picks it up immediately with zero idle context overhead.
- **Zero-Impact Canary Preflight (`preflight`)**: Boots the candidate profile on a random loopback port inside an isolated temporary `DSH_HOME` (sharing `node_modules` via symlink while omitting `ds-harness-remote` credentials so it **never** kicks your live Remote connection).
- **Turn-Aware Detached Cutover (`schedule-switch`)**: Watches the active `.v4.jsonl.zstd` session log via Node's native `zlib.zstdDecompressSync` and waits for `turn/end` (+ flush grace) before stopping the old PID.
- **Dual Health Gate + Instant Auto-Rollback**: Verifies both `/?token=... -> 303 -> Cookie -> 200 OK` **and** `ds-harness-remote` control plane reconnection (`server control connection online`). Any failure automatically restores the pre-change snapshot and brings the previous known-good instance back online.

---

## Installation

### Option 1 — Local / Skills CLI (Hot-loaded immediately, recommended)

```bash
# Via skills CLI:
npx skills add weijiafu14/dsh-safe-restart

# Or copy/symlink into your active DSH_HOME:
mkdir -p "${DSH_HOME:-$HOME/.dsh}/skills"
cp -R ./dsh-safe-restart "${DSH_HOME:-$HOME/.dsh}/skills/dsh-safe-restart"
```

### Option 2 — As a DSH Plugin Bundle

```bash
dsh plugin --profile web add -w dsh-safe-restart
```

---

## CLI Reference

```bash
# 1. Inspect live PID, Remote requirement, latest snapshot & last switch outcome
node scripts/safe-restart.mjs status

# 2. Capture rollback snapshot BEFORE modifying plugins or profile configs
node scripts/safe-restart.mjs snapshot --label "before-upgrade"

# 3. Canary preflight on a random port without touching the live server
node scripts/safe-restart.mjs preflight

# 4. Arm detached turn-aware switch + Remote health check + auto-rollback
node scripts/safe-restart.mjs schedule-switch --snapshot-id <snapshotId>

# 5. Manual rollback if needed
node scripts/safe-restart.mjs rollback --snapshot-id <snapshotId> [--restart]
```

## License

[MIT](./LICENSE)
