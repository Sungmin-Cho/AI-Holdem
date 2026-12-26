'use strict';
// The command that runs on every supported Node: `node tools/study-recovery-run.cjs <store>`, or `--remove <plan id>
// <store>` (docs/operations.ko.md, "끝날 때와 이어서 할 때"). `tools/study-recovery-plan.js` decides "was I started as
// the command?" by `import.meta.main`, which exists only from Node 22.18 and 24.2; this file is the command where it
// does not. Only a CommonJS module is told by node whether it is the module node started, so this file is CommonJS and
// decides by that record alone: it is the main module (`require.main`), nothing required it (`module.parent` is null:
// a program that requires it, a preload, `-e`, stdin, or an import() all leave something else there), and it runs on the
// main thread (a worker started on this file is its own main module). It looks at no path, no argv and no file: a
// program that loads this file starts nothing and reads nothing. The plan and the removal are the plan module's, as
// they are; this file only hands them the arguments and prints the answer.
// The trust boundary is a program that loads this file by any of the ways node itself records (require, import(), a
// preload, -e, stdin, a worker). A program that rewrites node's own records first (process.mainModule, the receiver of
// module.require, a property of worker_threads) is outside it, public API or not: such a program can import the plan
// module and call its functions without this file.
const { isMainThread } = require('node:worker_threads');

if (require.main === module && module.parent === null && isMainThread) {
  import('./study-recovery-plan.js').then(({ studyRecoveryCommand }) => {
    const { code, lines } = studyRecoveryCommand(process.argv.slice(2));
    console.log(lines.join('\n'));
    process.exitCode = code;
  }, () => {
    console.log(['refused runtime (cannot load the plan module)', 'plan withheld'].join('\n'));
    process.exitCode = 1;
  });
}
