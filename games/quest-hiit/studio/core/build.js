// The one entry the UI and the CLI both call: project (+ its MIDI files) -> chart.
import { arrange } from './arrange.js';
import { buildChart, chartStats, trackJson } from './chart_io.js';
import { generateDetailed } from './generate.js';
import { parseMidi } from './midi.js';
import { validate } from './project.js';

/**
 * buildTrack(project, loopFiles) -> {chartMid: Uint8Array, trackJson: string,
 *   stats, arrangement, gestures, problems, unmatchedEdits, warnings}
 * loopFiles: Map<file, Uint8Array | parsed MIDI> for every referencedFiles(project).
 * Throws when validate(project) reports problems (they are on err.problems).
 */
export function buildTrack(project, loopFiles = new Map()) {
  const problems = validate(project);
  if (problems.length) {
    const err = new Error(`invalid project: ${problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`);
    err.problems = problems;
    throw err;
  }
  const parsed = new Map();
  for (const [k, v] of loopFiles) parsed.set(k, v && v.tracks ? v : parseMidi(v));
  const arrangement = arrange(project, parsed);
  const { gestures, unmatched } = generateDetailed(project, arrangement);
  const stats = chartStats(project, arrangement, gestures);
  return {
    chartMid: buildChart(project, arrangement, gestures),
    trackJson: trackJson(project, stats),
    stats, arrangement, gestures, problems, unmatchedEdits: unmatched, warnings: arrangement.warnings,
  };
}
