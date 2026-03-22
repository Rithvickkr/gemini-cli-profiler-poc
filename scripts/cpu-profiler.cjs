/**
 * cpu-profiler.cjs — CPU profiling via CDP Profiler domain
 *
 * Usage:
 *   node scripts/cpu-profiler.cjs --port 9229 --duration 5 --output /tmp/profile.cpuprofile
 *
 * What it does:
 *   1. Connects to an external Node.js process via CDP WebSocket
 *   2. Enables the Profiler domain and sets 100µs sampling interval
 *   3. Starts CPU profiling for --duration seconds
 *   4. Stops profiling, saves the raw .cpuprofile
 *   5. Parses the profile and prints top functions ranked by self-time
 *
 * Why CDP over node:inspector?
 *   node:inspector.Session only profiles the CURRENT process.
 *   CDP over TCP works on ANY external Node.js process (Gemini CLI, user's app, etc.)
 *
 * Zero npm dependencies — only node:http and node:crypto from cdp-client.cjs.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const CDPClient = require('./cdp-client.cjs');

// ANSI colors
const RED     = '\x1b[31m';
const GREEN   = '\x1b[32m';
const YELLOW  = '\x1b[33m';
const CYAN    = '\x1b[36m';
const BOLD    = '\x1b[1m';
const DIM     = '\x1b[2m';
const RESET   = '\x1b[0m';

// ── CLI args ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf('--' + name);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

const PORT      = parseInt(getArg('port', '9229'), 10);
const DURATION  = parseFloat(getArg('duration', '5'));
const OUTPUT    = getArg('output', `./cpu_${Date.now()}.cpuprofile`);
const TOP       = parseInt(getArg('top', '15'), 10);

// ── Helpers ──────────────────────────────────────────────────────────────────
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function bar(pct, width = 20) {
  const filled = Math.round(pct / 100 * width);
  return GREEN + '█'.repeat(filled) + DIM + '░'.repeat(width - filled) + RESET;
}

function formatUrl(url, maxLen = 45) {
  if (!url) return '';
  // Strip file:// and trim long paths to the last 2 segments
  url = url.replace(/^file:\/\//, '');
  if (url.length > maxLen) {
    const parts = url.replace(/\\/g, '/').split('/');
    const short = '…/' + parts.slice(-2).join('/');
    return short.length < url.length ? short : url.slice(-maxLen);
  }
  return url;
}

// ── Analysis ─────────────────────────────────────────────────────────────────
/**
 * Parse a V8 CPU profile and return top functions by self-time.
 *
 * .cpuprofile format:
 *   nodes[]  — tree nodes, each with callFrame + hitCount (direct sample hits = self-time)
 *   samples  — array of nodeId for each sample tick
 *   timeDeltas — microseconds between samples (parallel to samples[])
 *   startTime / endTime — microseconds since epoch
 */
function analyzeProfile(profile) {
  const totalSamples = profile.samples ? profile.samples.length : 0;
  const durationUs   = profile.endTime - profile.startTime;
  const durationMs   = (durationUs / 1000).toFixed(1);

  // Build node map
  const nodeMap = {};
  for (const node of (profile.nodes || [])) {
    nodeMap[node.id] = node;
  }

  // Aggregate hitCount per node (self-time = direct hits)
  const entries = [];
  for (const node of (profile.nodes || [])) {
    const hitCount = node.hitCount || 0;
    if (hitCount === 0) continue;
    const frame = node.callFrame || {};
    const name  = frame.functionName || '(anonymous)';

    // Skip V8 internals that are not useful diagnostically
    if (name === '(root)' || name === '(idle)' || name === '(program)') continue;

    entries.push({
      name,
      url:      frame.url || '',
      line:     (frame.lineNumber >= 0) ? frame.lineNumber + 1 : null,
      col:      (frame.columnNumber >= 0) ? frame.columnNumber : null,
      hits:     hitCount,
      selfPct:  totalSamples > 0 ? (hitCount / totalSamples * 100) : 0,
    });
  }

  // Sort by self-time descending
  entries.sort((a, b) => b.hits - a.hits);

  return { entries, totalSamples, durationMs };
}

function printTable(entries, totalSamples, durationMs, topN, profileNodes) {
  console.log('');
  console.log(`${BOLD}${CYAN}CPU Profile Analysis${RESET}  ${DIM}(${durationMs}ms sampled, ${totalSamples} ticks)${RESET}`);
  console.log('');

  const show = entries.slice(0, topN);

  if (show.length === 0) {
    console.log(`${YELLOW}No user-code samples found. Try a longer --duration or heavier workload.${RESET}`);
    return;
  }

  // Header
  const W_RANK  = 4;
  const W_PCT   = 7;
  const W_BAR   = 22;
  const W_HITS  = 7;
  const W_NAME  = 30;
  const W_LOC   = 48;

  const header =
    `${DIM}Rank`.padEnd(W_RANK) + ' ' +
    'Self%'.padStart(W_PCT)     + ' ' +
    ' '.repeat(W_BAR)           + ' ' +
    'Ticks'.padStart(W_HITS)    + '  ' +
    'Function'.padEnd(W_NAME)   +
    'Location' + RESET;
  console.log(header);
  console.log(DIM + '─'.repeat(W_RANK + W_PCT + W_BAR + W_HITS + W_NAME + W_LOC + 5) + RESET);

  show.forEach((e, i) => {
    const rank   = String(i + 1).padStart(W_RANK - 1);
    const pct    = e.selfPct.toFixed(1).padStart(W_PCT - 1) + '%';
    const b      = bar(e.selfPct, W_BAR - 2);
    const hits   = String(e.hits).padStart(W_HITS);
    const name   = (e.name.length > W_NAME - 1 ? e.name.slice(0, W_NAME - 4) + '...' : e.name).padEnd(W_NAME);
    const loc    = e.url
      ? formatUrl(e.url) + (e.line ? `:${e.line}` : '')
      : '';

    // Color top entries
    const rowColor = i === 0 ? RED : i < 3 ? YELLOW : RESET;

    console.log(
      `${DIM}${rank}${RESET} ` +
      `${rowColor}${pct}${RESET} ` +
      `${b} ` +
      `${DIM}${hits}${RESET}  ` +
      `${BOLD}${name}${RESET}` +
      `${DIM}${loc}${RESET}`
    );
  });

  console.log('');

  // GC stats if present
  const gcNode = (profileNodes || []).find(n => (n.callFrame || {}).functionName === '(garbage collector)');
  if (gcNode && gcNode.hitCount > 0) {
    const gcPct = totalSamples > 0 ? (gcNode.hitCount / totalSamples * 100).toFixed(1) : '0.0';
    console.log(`${DIM}GC overhead: ${gcPct}% (${gcNode.hitCount} ticks)${RESET}`);
    console.log('');
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log('');
  console.log(`${BOLD}${CYAN}CPU Profiler${RESET}  ${DIM}port=${PORT}  duration=${DURATION}s  top=${TOP}${RESET}`);
  console.log('');

  // 1. Discover target
  console.log(`${DIM}Discovering target on port ${PORT}...${RESET}`);
  const target = await CDPClient.discover(PORT);
  console.log(`${GREEN}Connected to:${RESET} ${target.title || target.url || 'unknown'}`);

  const client = new CDPClient();
  await client.connect(target.webSocketDebuggerUrl);

  try {
    // 2. Enable Profiler
    await client.send('Profiler.enable');

    // 3. Set sampling interval (100µs — high resolution, low overhead)
    await client.send('Profiler.setSamplingInterval', { interval: 100 });

    // 4. Start profiling
    await client.send('Profiler.start');
    console.log(`${GREEN}Profiling started${RESET}  ${DIM}(sampling for ${DURATION}s...)${RESET}`);

    // Progress indicator during profiling
    const steps = Math.min(20, Math.ceil(DURATION));
    const stepMs = (DURATION * 1000) / steps;
    process.stdout.write('  [');
    for (let i = 0; i < steps; i++) {
      await sleep(stepMs);
      process.stdout.write(GREEN + '█' + RESET);
    }
    process.stdout.write(']\n');

    // 5. Stop profiling
    console.log(`${DIM}Stopping profiler...${RESET}`);
    const result = await client.send('Profiler.stop');
    const profile = result.profile;

    // 6. Save .cpuprofile
    const outPath = path.resolve(OUTPUT);
    const outDir  = path.dirname(outPath);
    if (!require('node:fs').existsSync(outDir)) {
      require('node:fs').mkdirSync(outDir, { recursive: true });
    }
    fs.writeFileSync(outPath, JSON.stringify(profile, null, 2));
    console.log(`${GREEN}Saved:${RESET} ${BOLD}${outPath}${RESET}`);

    // 7. Analyze and print table
    const { entries, totalSamples, durationMs } = analyzeProfile(profile);
    printTable(entries, totalSamples, durationMs, TOP, profile.nodes);

    // 8. Emit a summary JSON for downstream tools (cpuprofile-to-perfetto)
    const summaryPath = outPath.replace(/\.cpuprofile$/, '_summary.json');
    const summary = {
      timestamp: Date.now(),
      profileFile: outPath,
      durationMs: parseFloat(durationMs),
      totalSamples,
      topFunctions: entries.slice(0, TOP).map(e => ({
        name:    e.name,
        url:     e.url,
        line:    e.line,
        hits:    e.hits,
        selfPct: parseFloat(e.selfPct.toFixed(2)),
      })),
    };
    fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
    console.log(`${DIM}Summary: ${summaryPath}${RESET}`);
    console.log('');
    console.log(`${BOLD}Next step:${RESET} generate a Perfetto flame chart:`);
    console.log(`  node scripts/cpuprofile-to-perfetto.cjs --input ${outPath} --output /tmp/cpu_trace.json`);
    console.log('');

  } finally {
    client.disconnect();
  }
}

main().catch(err => {
  console.error(`${RED}FATAL: ${err.message}${RESET}`);
  if (err.message.includes('No inspect target')) {
    console.error(`${DIM}Start your process with: node --inspect=${PORT} app.js${RESET}`);
  }
  process.exit(1);
});
