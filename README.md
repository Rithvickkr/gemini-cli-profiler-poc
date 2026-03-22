# Gemini CLI Profiler POC

Proof-of-concept for the **Gemini CLI Debugging & Profiling Skills Suite** — a GSoC 2026 proposal.

Demonstrates zero-dependency CDP WebSocket client, heap snapshot capture from external processes, 3-snapshot leak detection, retainer chain analysis, streaming parser, CPU profiling, and dual Perfetto trace generation.

## One-Command Demo

```bash
node scripts/demo-full.cjs
```

This single command runs the **entire 8-step pipeline**:
1. Spawns a leaky Node.js process as an **external** child process with `--inspect`
2. Connects via CDP WebSocket (cross-process, not `node:inspector`)
3. Captures 3 heap snapshots with forced GC between each
4. Diffs snapshots using the 3-snapshot technique with 5-layer noise filtering
5. Generates a Perfetto memory trace (anomaly bars + heap growth counters)
6. Finds retainer chains for leaked constructors (GC root → leak path)
7. CPU profiles the process via CDP `Profiler.start/stop`
8. Generates a Perfetto CPU flame chart

## Run Tests

```bash
node --test test/run-tests.cjs
```

16 tests across 7 suites — validates schema correctness, cross-script consistency, zero-dependency compliance, and retainer chain accuracy.

## Architecture

```
┌─────────────────────────────────────────────┐
│              Gemini CLI LLM                  │
│  (Reads SKILL.md → runs scripts via Shell   │
│   → interprets results → suggests fixes)     │
└──────────┬──────────────┬───────────────────┘
           │              │
       SKILL.md      scripts/*.cjs
    (LLM workflow    (data capture
     instructions)    & analysis)
```

**Key design decisions:**
- **Zero npm dependencies** — only `node:http`, `node:fs`, `node:crypto`, `node:path`
- **CDP over WebSocket** (not `node:inspector`) — `node:inspector` only connects to the *current* process; profiling external processes requires CDP over WebSocket
- **`.cjs` format** — matches Gemini CLI's existing skill script pattern
- **LLM-friendly output** — colored text tables that fit within ShellTool's 16MB buffer
- **3-snapshot technique** — filters transient allocations, isolates true leaks

### Why not `node:inspector`?

The `node:inspector` module's `Session` class only connects to the **current** process. For diagnostic skills, we need to profile **external** processes — a user's app, Gemini CLI itself, or any `node --inspect` target. This requires the Chrome DevTools Protocol over WebSocket, which is what `cdp-client.cjs` implements from scratch using only `node:http` (RFC 6455 framing, no `ws` package).

### Self-Profiling Gemini CLI

This architecture can profile Gemini CLI itself:

```bash
# Start Gemini CLI with inspector
node --inspect=9230 ./node_modules/.bin/gemini

# In another terminal, while Gemini CLI is running:
node scripts/take-snapshot.cjs --port 9230 --count 3 --interval 5 --output-dir ./gemini-snapshots
node scripts/compare-snapshots.cjs --dir ./gemini-snapshots
node scripts/retainer-analysis.cjs --file ./gemini-snapshots/snapshot_2.heapsnapshot --diff ./gemini-snapshots/diff_summary.json
node scripts/cpu-profiler.cjs --port 9230 --duration 10 --output ./gemini-cpu.cpuprofile
```

This directly addresses the issue statement: *"directly applicable to diagnosing Gemini CLI's own memory bloat and leaks."*

## Files

| File | Lines | Purpose |
|------|-------|---------|
| `scripts/cdp-client.cjs` | ~316 | Zero-dep WebSocket CDP client with RFC 6455 frame parser, fragmentation, ping/pong |
| `scripts/take-snapshot.cjs` | ~166 | Multi-snapshot capture with GC between, from external process |
| `scripts/analyze-snapshot.cjs` | ~187 | Parse V8 `.heapsnapshot` format, colored constructor tables |
| `scripts/compare-snapshots.cjs` | ~273 | 3-snapshot diff with 5-layer noise filtering, JSON summary output |
| `scripts/retainer-analysis.cjs` | ~230 | BFS retainer chain finder — shows WHY objects can't be GC'd |
| `scripts/streaming-parser.cjs` | ~270 | SAX-like streaming parser for 500MB+ snapshots (256MB RSS cap) |
| `scripts/snapshot-to-perfetto.cjs` | ~150 | Generate Perfetto memory trace (anomaly bars + counters) |
| `scripts/cpu-profiler.cjs` | ~269 | CDP-based CPU profiler with hot path analysis + GC overhead detection |
| `scripts/cpuprofile-to-perfetto.cjs` | ~253 | Convert `.cpuprofile` to Perfetto flame chart (Begin/End reconstruction) |
| `scripts/demo-full.cjs` | ~250 | One-command 8-step end-to-end demo |
| `scripts/demo-leak.cjs` | ~57 | Multi-type realistic leak (RequestContext + Buffer + Map + closures) |
| `prompt_template.txt` | ~55 | LLM analysis prompt with cross-correlation rules + retainer guidance |
| `SKILL.md` | ~169 | Gemini CLI skill format with full workflow + troubleshooting |
| `test/run-tests.cjs` | ~200 | 16 unit tests across 7 suites (node:test, zero dependencies) |

**Total: ~2,850 lines, 14 files, zero npm dependencies.**

## Manual Usage

```bash
# Terminal 1: Start a leaky process with inspector
node --inspect=9229 scripts/demo-leak.cjs

# Terminal 2: Capture 3 snapshots (5s apart, GC between)
node scripts/take-snapshot.cjs --port 9229 --count 3 --interval 5 --output-dir ./snapshots

# Diff with 3-snapshot technique
node scripts/compare-snapshots.cjs --dir ./snapshots

# Find retainer chains for leaked constructors
node scripts/retainer-analysis.cjs --file ./snapshots/snapshot_2.heapsnapshot --diff ./snapshots/diff_summary.json

# Generate Perfetto traces
node scripts/snapshot-to-perfetto.cjs --input ./snapshots/diff_summary.json --output memory_trace.json
node scripts/cpuprofile-to-perfetto.cjs --input ./cpu_profile.cpuprofile --output cpu_trace.json

# Streaming parser (for large snapshots)
node scripts/streaming-parser.cjs --file ./snapshots/snapshot_0.heapsnapshot --max-rss 256

# Single snapshot analysis
node scripts/analyze-snapshot.cjs --file ./snapshots/snapshot_0.heapsnapshot
```

## What This Proves

| Challenge | Proven By |
|-----------|-----------|
| Zero-dep CDP over WebSocket | `cdp-client.cjs` — full RFC 6455 framing, fragmentation, ping/pong |
| External process profiling | `demo-full.cjs` connects to a **separate** `--inspect` process |
| `node:inspector` is insufficient | Architecture requires cross-process — CDP WebSocket is the only option |
| 3-snapshot leak detection | `compare-snapshots.cjs` — 5-layer noise filtering pipeline |
| Retainer chain analysis | `retainer-analysis.cjs` — BFS from leaked objects to GC roots |
| Streaming large snapshots | `streaming-parser.cjs` — 256MB RSS cap, works on 1GB+ files |
| CPU profiling via CDP | `cpu-profiler.cjs` — hot path ranking, GC overhead detection |
| Dual Perfetto integration | Memory trace + CPU flame chart, both loadable in ui.perfetto.dev |
| V8 snapshot format mastery | Stride-based flat array indexing, edge traversal, constructor resolution |
| LLM orchestration | `SKILL.md` + `prompt_template.txt` guide LLM through diagnostic workflow |
| Test coverage | 16 tests / 7 suites verifying schema, consistency, and zero-dep compliance |
| Self-profiling Gemini CLI | Same scripts work on `node --inspect` Gemini CLI process |

## Platform Notes

`node --inspect` uses **TCP on all platforms** (Windows, macOS, Linux). Named pipes are only used for the internal IPC channel (`process.send()`), not for the inspector WebSocket. This POC is tested on Windows first and works identically across platforms.

## Prototype Limitations

These are intentional simplifications that the full GSoC implementation addresses:

| Prototype | Production (GSoC) |
|-----------|-------------------|
| Streaming parser (separate script) | Integrated streaming into all analysis scripts |
| BFS retainer chains (limited depth) | Dominator tree (Lengauer-Tarjan) for retained sizes |
| No scriptable debugger | Batch-mode CDP breakpoints, eval, call stacks |
| No binary size analysis | Bundle dependency mapping + tree-shaking analysis |

## Requirements

- Node.js 20+ (no other dependencies)
