// Where the gradebook reads coursework marks from. Each kind of coursework registers itself here:
//   describe(conn, sourceId) -> { title, subjectId, offeringId, termId, outOf } | null
//   marks(conn, sourceId)    -> [{ studentId, score }]   (score null = not marked yet)
// The gradebook only ever reads. Coursework modules never write to gradebook tables.
const sources = {};
export const registerMarkSource = (type, source) => { sources[type] = source; };
export const markSource = (type) => sources[type];
export const markSourceTypes = () => Object.keys(sources);
