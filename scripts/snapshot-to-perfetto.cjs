/**
 * snapshot-to-perfetto.cjs — Convert diff summary to Perfetto JSON trace
 *
 * Usage: node snapshot-to-perfetto.cjs --input diff_summary.json --output trace.json
 *
 * Generates Chrome JSON Trace Event format loadable in ui.perfetto.dev:
 *   - ph:"M" metadata events (process/thread names)
 *   - ph:"i" instant events marking snapshot points
 *   - ph:"X" complete events for each anomaly spanning the capture window
 *   - ph:"C" counter events tracking heap growth
 *
 * Zero npm dependencies.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BOLD = '\x1b[1m';
const GREEN = '\x1b[32m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf('--' + name);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

const inputFile = getArg('input', null);
const outputFile = getArg('output', './trace.json');

if (!inputFile) {
  console.error('ERROR: --input is required (path to diff_summary.json)');
  console.error('Usage: node snapshot-to-perfetto.cjs --input diff_summary.json --output trace.json');
  process.exit(1);
}

function main() {
  const summary = JSON.parse(fs.readFileSync(path.resolve(inputFile), 'utf8'));
  const events = [];
  const pid = 1;
  const tid = 1;
  const baseTs = summary.timestamp * 1000 || Date.now() * 1000; // microseconds

  // Metadata: process name matches project name for Perfetto UI
  events.push({
    ph: 'M', name: 'process_name', pid, tid,
    args: { name: 'heapsnapshot-poc' },
  });
  events.push({
    ph: 'M', name: 'thread_name', pid, tid,
    args: { name: 'Heap Analysis' },
  });

  // Instant events for snapshot capture points (shown as markers on the timeline)
  const snapshotNames = [summary.baseline, summary.warmup, summary.current].filter(Boolean);
  snapshotNames.forEach((name, i) => {
    events.push({
      ph: 'i', name: `Snapshot: ${name}`, pid, tid, s: 'g',
      ts: baseTs + i * 5000000, // 5s apart
      args: { file: name, index: i },
    });
  });

  const windowDuration = (snapshotNames.length - 1) * 5000000; // microseconds
  const anomalyCount = summary.anomalies ? summary.anomalies.length : 0;

  // Counter #1: Heap Growth Anomaly Count (tid=1)
  events.push({
    ph: 'C', name: 'Heap Growth Anomaly Count', pid, tid,
    ts: baseTs,
    args: { count: 0 },
  });
  events.push({
    ph: 'C', name: 'Heap Growth Anomaly Count', pid, tid,
    ts: baseTs + windowDuration,
    args: { count: anomalyCount },
  });

  // Counter #2: Heap Growth Total Growth (bytes) (tid=2)
  events.push({
    ph: 'M', name: 'thread_name', pid, tid: 2,
    args: { name: 'Heap Growth Total Growth (bytes)' },
  });
  events.push({
    ph: 'C', name: 'Heap Growth Total Growth (bytes)', pid, tid: 2,
    ts: baseTs,
    args: { bytes: 0 },
  });
  events.push({
    ph: 'C', name: 'Heap Growth Total Growth (bytes)', pid, tid: 2,
    ts: baseTs + windowDuration,
    args: { bytes: summary.totalDelta },
  });

  // Complete events for each anomaly — separate thread per leak, numbered "Leak #N: Constructor tid"
  if (summary.anomalies && summary.anomalies.length > 0) {
    summary.anomalies.forEach((a, i) => {
      const leakTid = tid + 2 + i; // start at tid=3
      const leakNum = i + 1;

      // Thread name: "Leak #N: Constructor tid" — matches Perfetto's display style
      events.push({
        ph: 'M', name: 'thread_name',
        pid, tid: leakTid,
        args: { name: `Leak #${leakNum}: ${a.constructor} ${leakTid}` },
      });

      // Complete event spanning the capture window — bar label shows constructor name
      events.push({
        ph: 'X', name: a.constructor,
        pid, tid: leakTid,
        ts: baseTs, dur: windowDuration,
        cat: 'memory',
        args: {
          constructor: a.constructor,
          countDelta: `+${a.countDelta}`,
          sizeDelta: a.sizeDeltaFormatted,
          currentCount: a.currentCount,
          currentSize: a.currentSize,
        },
      });

      // Counter for this constructor's growth
      events.push({
        ph: 'C', name: a.constructor, pid, tid: leakTid,
        ts: baseTs,
        args: { count: a.currentCount - a.countDelta },
      });
      events.push({
        ph: 'C', name: a.constructor, pid, tid: leakTid,
        ts: baseTs + windowDuration,
        args: { count: a.currentCount },
      });
    });
  }

  const trace = { traceEvents: events };
  const outPath = path.resolve(outputFile);
  fs.writeFileSync(outPath, JSON.stringify(trace, null, 2));

  console.log(`${GREEN}Perfetto trace saved:${RESET} ${BOLD}${outPath}${RESET}`);
  console.log(`${DIM}Open https://ui.perfetto.dev and load the file${RESET}`);
  console.log(`Events: ${events.length} (${summary.anomalies ? summary.anomalies.length : 0} anomaly tracks)`);
}

main();
