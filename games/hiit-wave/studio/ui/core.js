// The chart core for the page and the render worker, plus the few lookups on a
// build that several panels need. A store with no build yet passes `undefined`
// for `arr`, so these fall back to the project.

export * from "../core/index.js";
import { DEFAULT_TEMPO_US, TempoMap, validate } from "../core/index.js";

const EMPTY_TEMPO = new TempoMap(480, [{ tick: 0, us: DEFAULT_TEMPO_US }]);

export const tempoOf = (arr) => arr?.tempo || EMPTY_TEMPO;

/** [{start, end, kind, intensity}] in ticks. */
export const sectionsOf = (arr) => arr?.sectionsTicks || [];

export const endTickOf = (arr) => arr?.endTick || 0;

export const ppqOf = (arr, project) => arr?.ppq || project?.ppq || 480;

/** Validation problems as strings. */
export const problemsOf = (project) => validate(project).map((x) => `${x.path ? x.path + ": " : ""}${x.message}`);
