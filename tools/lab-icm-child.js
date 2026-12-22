// The child of one large-field ICM or game-simulation computation (see tools/lab-icm-serve.js). Started by the lab with
// the solver child's arguments (a process that only imports this module has no such argument): one of another protocol
// ends at once.
import { CHILD_FLAG, CHILD_PROTOCOL } from './lab-solver-process.js';
import { die, serveLabIcm } from './lab-icm-serve.js';

if (process.argv[2] === CHILD_FLAG) {
  if (process.argv[3] !== CHILD_PROTOCOL) die();
  else serveLabIcm();
}
