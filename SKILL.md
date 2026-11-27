---
name: dsh-safe-restart
description: Zero-downtime-preflight, turn-aware safe restart and automatic Remote-verified rollback workflow for DeepSeek Harness (`dsh web`). Use whenever restarting DSH Web, applying plugin/bundle upgrades, editing Cordis profile patches, or diagnosing a restart/rollback.
whenToUse: Whenever the user asks to restart DeepSeek Harness (`dsh web`), activate newly built/installed plugins or profile config changes, or ensure `ds-harness-remote` reconnects safely without losing remote access.
---

# DeepSeek Harness Safe Restart (`dsh-safe-restart`)

Never run ad-hoc `kill`, `pkill`, or hand-written restart loops against the live `dsh web` server. Doing so mid-turn truncates your own reply, risks leaving a broken plugin/config unable to boot, and permanently strands users connected over mobile/remote `ds-harness-remote`.

Always use the deterministic script bundled in this skill's directory (`scripts/safe-restart.mjs`). Resolve `scripts/safe-restart.mjs` relative to this skill's directory (`resourceBase`).

---

## Mandatory 4-Step Safe Restart SOP

### Step 1 — Inspect & Snapshot **Before** Modifying Live Profile State
Before running `dsh plugin add/remove`, editing `profiles/<profile>/cordis.patch.yml`, or overwriting files inside `profiles/<profile>/node_modules/`:

```bash
node <skill-dir>/scripts/safe-restart.mjs status
node <skill-dir>/scripts/safe-restart.mjs snapshot --label "before-<change-name>"
```

- Record the returned `snapshotId`.
- If you already modified `node_modules/<pkg>` in-place before taking a snapshot and have a known-good backup directory on disk, seed the snapshot explicitly so rollback restores the known-good code:
  ```bash
  node <skill-dir>/scripts/safe-restart.mjs snapshot \
    --label "known-good-baseline" \
    --plugin-source <pkg-name>=/path/to/known-good-dir
  ```

### Step 2 — Apply Your Plugin / Config Update on Disk
Build, test, and stage the new plugin bundle or profile patch on disk **without** killing the running `dsh web` process.

### Step 3 — Run Zero-Impact Canary Preflight (`preflight`)
Verify that the updated profile actually boots and passes DSH Web's `/?token=...` -> `303 See Other` + `Set-Cookie` -> `HTTP 200` authentication gate in an isolated temporary `DSH_HOME` on a random loopback port:

```bash
node <skill-dir>/scripts/safe-restart.mjs preflight
```

- **Why this is 100% safe**: Canary preflight creates a temporary `DSH_HOME` without copying `ds-harness-remote` host credentials, so it **never** steals or drops the user's active mobile/5G Remote signaling session.
- **If `preflight` fails (`ok: false`)**: **STOP immediately.** Do **not** touch the live process. Read `reason` and `diagnostics`, fix the bug (or run `rollback --snapshot-id <id>` to revert the disk files), and re-run `preflight` until `ok: true`.

### Step 4 — Arm Turn-Aware Cutover + Auto-Rollback (`schedule-switch`)
Once `preflight` returns `"ok": true`, arm the detached background watchdog:

```bash
node <skill-dir>/scripts/safe-restart.mjs schedule-switch --snapshot-id <snapshotId>
```

**CRITICAL — End your turn promptly after running `schedule-switch`:**
1. `schedule-switch` launches a clean, detached watchdog process and returns immediately while keeping the live server untouched.
2. The watchdog monitors the active session's `.v4.jsonl.zstd` event log until your current turn writes `turn/end` (+ `1.5s` flush grace, up to `300s` max wait), ensuring your full message reaches the user cleanly before cutover begins.
3. After `turn/end`, the watchdog stops the old `dsh web` PID, starts the new instance in a sanitized environment, and verifies **both**:
   - Local HTTP bootstrap authentication (`303 -> Cookie -> 200 OK`); and
   - `ds-harness-remote` reconnection (`server control connection online` / `authenticated peer channel ready`) whenever paired Remote credentials exist.
4. If either check fails or times out, the watchdog **automatically kills the bad candidate, restores `<snapshotId>`, boots the previous working server, and records full failure diagnostics** in `<dshHome>/safe-restart/last-switch.json`.

---

## Post-Restart Verification & Rollback Diagnostics

When the user replies after a restart (or asks why a restart rolled back), run:

```bash
node <skill-dir>/scripts/safe-restart.mjs status
```

- Check `lastSwitch.status`:
  - `"succeeded"`: Confirm `activePid`, `httpOk: true`, and `remoteOk: true`.
  - `"rolled_back"`: Report that automatic rollback kept their Remote session alive, and inspect `lastSwitch.reason` + `lastSwitch.diagnostics` to pinpoint the exact startup failure.
  - `"aborted_turn_timeout"`: The previous turn stayed open longer than `--turn-timeout-sec`, so the watchdog aborted safely without touching the live PID.
