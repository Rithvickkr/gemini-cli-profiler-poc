---
name: memory-cpu-profiler
description: Profile and debug Node.js memory and CPU usage. Use when asked to find memory leaks, take heap snapshots, analyze heap usage, investigate high memory consumption, profile CPU hotspots, generate flame charts, or detect performance regressions in any Node.js process including Gemini CLI itself.
---

# Memory + CPU Profiler — Heap Snapshot & CPU Flame Chart

## Workflow

### Step 1: Start Target Process with --inspect

The target Node.js process must be running with the `--inspect` flag:

```bash
# User's application
node --inspect=9229 app.js

# Gemini CLI itself
node --inspect=9230 ./bundle/gemini.js
```

If the process is already running without `--inspect`, it must be restarted.

### Step 2: Capture 3 Heap Snapshots

Use the 3-snapshot technique — captures with forced GC between each:

```bash
node <skill-path>/scripts/take-snapshot.cjs --port 9229 --count 3 --interval 5 --output-dir /tmp/snapshots
```

Between snapshots, ask the user to perform the actions they suspect cause the leak
(e.g., "send a few prompts", "open and close files", "make API requests").

For a single quick snapshot:
```bash
node <skill-path>/scripts/take-snapshot.cjs --port 9229 --output /tmp/heap.heapsnapshot
```

### Step 3: Diff Snapshots (Leak Detection)

Run the 3-snapshot diff with noise filtering:

```bash
node <skill-path>/scripts/compare-snapshots.cjs --dir /tmp/snapshots --top 15
```

This filters out system types, cache patterns, stable-count noise, and transient
allocations (objects in S3 but not in S2). What remains are true leak candidates.

### Step 4: Analyze Individual Snapshot

For deeper analysis of a single snapshot:

```bash
node <skill-path>/scripts/analyze-snapshot.cjs --file /tmp/snapshots/snapshot_0.heapsnapshot --top 20
```

### Step 5: Retainer Chain Analysis

Find WHY leaked objects can't be garbage collected:

```bash
node <skill-path>/scripts/retainer-analysis.cjs \
  --file /tmp/snapshots/snapshot_2.heapsnapshot \
  --diff /tmp/snapshots/diff_summary.json --depth 6
```

This walks containment edges backward from leaked objects to GC roots using BFS.
Example output: `RequestContext → (array) → Map → leakedContexts → Context`

For a specific constructor:
```bash
node <skill-path>/scripts/retainer-analysis.cjs \
  --file /tmp/snapshots/snapshot_2.heapsnapshot --constructor RequestContext
```

### Step 6: Generate Perfetto Trace

For visual exploration in ui.perfetto.dev:

```bash
node <skill-path>/scripts/snapshot-to-perfetto.cjs \
  --input /tmp/snapshots/diff_summary.json --output /tmp/trace.json
```

Tell the user to open https://ui.perfetto.dev and load the generated file.

### Step 7: Streaming Parser (Large Snapshots)

For snapshots > 200MB where `JSON.parse()` would OOM:

```bash
node <skill-path>/scripts/streaming-parser.cjs \
  --file /tmp/large-snapshot.heapsnapshot --max-rss 256
```

This reads the heapsnapshot incrementally without loading the entire JSON into memory.
Enforces a configurable RSS cap (default 256MB).

### Step 8: Interpret Results

When reading the diff output, apply these diagnostic patterns:

**RequestContext / custom class growing**: Direct evidence of a leak. Check for
missing cleanup — dispose(), close(), removeListener() in that class.

**Buffer + ArrayBuffer growing together**: Streams not being consumed, response
bodies not drained, or intentional caching without eviction.

**Object + closure growing at same rate**: Closures capturing parent scope.
Look for .on() without .off(), or callbacks stored without cleanup.

**Map/Set growing**: Entries added without .delete(), missing eviction policy.

**Cross-correlation rule**: If multiple constructors grow at the same rate
(same countDelta), they are likely fields of the same leaked parent object.
Identify the root object that contains them all.

Use the prompt template in `prompt_template.txt` for structured LLM analysis.

---

## CPU Profiling Workflow

### Step A: Capture CPU Profile

Profile any running Node.js process (started with `--inspect`) for N seconds:

```bash
node <skill-path>/scripts/cpu-profiler.cjs --port 9229 --duration 10 --top 15 --output /tmp/profile.cpuprofile
```

This prints a ranked self-time table:
```
Rank  Self%  ████████████░░░░░░░░  Ticks  Function                      Location
   1  42.3%  █████████░░░░░░░░░░░   1234  parseJsonResponse             src/api/client.js:87
   2  18.1%  ████░░░░░░░░░░░░░░░░    528  buildPrompt                   src/core/prompt.js:42
   ...
```

- **GC overhead** is reported separately — high GC% indicates memory pressure
- Use `--duration 30` for regression benchmarks; `--duration 5` for quick checks

### Step B: Generate CPU Flame Chart (Perfetto)

```bash
node <skill-path>/scripts/cpuprofile-to-perfetto.cjs \
  --input /tmp/profile.cpuprofile --output /tmp/cpu_trace.json
```

Open `https://ui.perfetto.dev`, load `cpu_trace.json`, then:
- Expand the **cpu-profiler-poc** process
- Click the **CPU Flame Chart** thread
- Zoom into hot regions to see callers → callees

### Step C: Interpret CPU Results

**Hot function in tight loop**: Look at callers in the flame chart. If a utility is
called millions of times from a single hot path, memoize or batch it.

**High GC% (>15%)**: Correlate with the memory leak diff — short-lived object
allocation in a hot loop triggers GC pressure. Fix the leak to reduce GC.

**Flat profile (many small functions)**: Often framework overhead. Check whether
the hot path can be short-circuited with an early return or a cache lookup.

**Regression detection**: Run cpu-profiler before and after a change:
```bash
node scripts/cpu-profiler.cjs --duration 30 --output /tmp/before.cpuprofile
# apply change
node scripts/cpu-profiler.cjs --duration 30 --output /tmp/after.cpuprofile
```
Compare top-function self-% between the two summary files.

---

## Troubleshooting

- **"No inspect target on port N"**: Process not started with `--inspect=N`
- **"Connection timed out"**: Process may have crashed or port is blocked
- **"File exceeds prototype parser limit"**: Snapshot > ~200MB; use `streaming-parser.cjs` instead
- **No anomalies in diff**: Leak may be too small; increase interval between snapshots or run more iterations

## Full Demo (Memory + CPU)

Run the entire pipeline — memory leak detection AND CPU flame chart — in one command:

```bash
node <skill-path>/scripts/demo-full.cjs
```

This runs all 8 steps automatically:
1. Spawns external leaky process with `--inspect`
2. Captures 3 heap snapshots via CDP
3. Diffs snapshots (3-snapshot technique + noise filtering)
4. Generates Perfetto memory trace
5. Finds retainer chains for leaked constructors
6. CPU-profiles the same external process (5s)
7. Converts CPU profile to Perfetto flame chart
8. Prints paths to all output files for analysis
