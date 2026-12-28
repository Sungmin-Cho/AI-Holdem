// Version constants of the preflop solver. Each one goes into the spec hash (DESIGN §4.8): changing what a part
// computes means raising its version, so an old cached result never answers for a new rule. Version 1 of each is what
// the first merge of this module (#498 PR-A) computes; from then on, a change that gives other result bytes for the same
// spec hash raises the version of the part it changes (a model built another way: MODEL_VERSION).
export const SPEC_SCHEMA = 1; // the spec's normal form
// 2 (#498 PR-B2a): rules 10 and 11 of a stack per seat (a seat with all its chips in is not asked again and stays
// counted against the caps; an end with a seat all-in is an all-in end); the trees of equal stacks are those of 1
export const TREE_VERSION = 2; // tree rules 1-11, the pushfold shape, units and outside slots
export const MODEL_VERSION = 1; // how a model is built from the all-in tables or a synthetic source
export const LOWRANK_VERSION = 1; // the per-class decomposition of the three-way families
// (#498 PR-B2b, DESIGN §13.5) the ICM families (the five ordering families and their owner rule): in the hash of an
// ICM spec only, so the chip specs' hashes stay those of LOWRANK_VERSION 1
export const LOWRANK_ICM_VERSION = 1;
export const KERNEL_VERSION = 1; // the update, the stopping rule (checks every 25 iterations) and the values
export const RESULT_SCHEMA = 1; // the result's fields
export const ENCODING_VERSION = 1; // the result's bytes
export const LOWRANK_TERMS = 16; // the coordinator's ruling: 16 terms per class
