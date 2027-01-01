// The command line of the precomputed library (#577).
//
//   node tools/solver-library.js plan        what each bundle holds, how long it may take and what this machine allows
//   node tools/solver-library.js status      where the library is on this machine, what it takes and what of each bundle is there
//   node tools/solver-library.js flop-sets   prints training/solver/library/flop-sets.js, picked anew (it is committed)
//
// None writes anything or solves anything: a bundle is solved by the study service.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { solverMemory } from './solver-resources.js';
import { allFlops } from '../training/solver/library/flops.js';
import { pickFlops } from '../training/solver/library/flop-pick.js';

const SIZES = Object.freeze([25, 49, 95]);
const GIB = 1024 ** 3;

/** The text of training/solver/library/flop-sets.js, from the rule that picks the flops. */
export function flopSetsSource() {
  const sets = pickFlops(allFlops(), SIZES);
  const rows = (list) => {
    const out = [];
    for (let at = 0; at < list.length; at += 6) out.push(`    ${list.slice(at, at + 6).map(([flop, weight]) => `['${flop}', ${weight}]`).join(', ')},`);
    return out.join('\n');
  };
  return `// The flops the library solves (#577), with how much of all 22,100 each stands for, in millionths. Made by
// \`node tools/solver-library.js flop-sets\` from the rule in flop-pick.js; not edited by hand. A set never changes: other flops
// or weights are another set, with another name ('fs2-...'). The flops of a set are the first of the next one, in the order they
// were picked; the weights of each set are its own.
const freeze = (sets) => { for (const set of Object.values(sets)) { set.forEach(Object.freeze); Object.freeze(set); } return Object.freeze(sets); };
export const FLOP_SETS = freeze({
${SIZES.map((size) => `  'fs1-${size}': [\n${rows(sets[size])}\n  ],`).join('\n')}
});
`;
}

/** What `plan` says, line by line. `total` is the memory of the machine in bytes. */
export async function planLines({ total } = {}) {
  const { BUNDLES, bundleReference, configOf } = await import('../training/solver/library/grid.js');
  const limit = solverMemory(total) / GIB;
  const lines = [`이 컴퓨터에서 풀이 하나가 쓸 수 있는 메모리: ${limit.toFixed(1)}GiB`, '시간과 메모리는 참고 장비에서 잰 어림입니다. 실제로 들어가는지는 풀 때 플랍마다 다시 봅니다.', ''];
  for (const bundle of BUNDLES) {
    const { items, hours, gib } = bundleReference(bundle);
    lines.push(`${bundle.name} (${bundle.id}): ${items}개, ${hours.map((x) => x.toFixed(1)).join('~')}시간, 최대 ${gib.toFixed(1)}GiB${bundle.after === null ? '' : ' (기본에 더하는 것만)'}`);
    for (const { name, reference } of bundle.configs.map(configOf)) if (reference.gib > limit) lines.push(`  메모리가 모자랄 수 있음: ${name} (참고 ${reference.gib.toFixed(1)}GiB)`);
  }
  return lines;
}

/** What `status` says, line by line, of the library in `dir`. Every item is read: what is not whole is not there. */
export async function statusLines({ dir } = {}) {
  const { LIBRARY_STORE, createLibraryStore, libraryDir } = await import('./library-store.js');
  const { labChart } = await import('./drill-cli.js');
  const { BUNDLES, bundleItems } = await import('../training/solver/library/grid.js');
  const folder = dir ?? libraryDir();
  const store = createLibraryStore({ dir: folder });
  const { items, bytes } = store.used();
  const lines = [`폴더: ${folder}`, `쓴 용량: ${(bytes / 1e6).toFixed(1)}MB, 파일 ${items}개 (한도 ${LIBRARY_STORE.maxBytes / 1e9}GB)`, ''];
  for (const bundle of BUNDLES) {
    const wanted = bundleItems(bundle, labChart);
    lines.push(`${bundle.name} (${bundle.id}): ${wanted.length}개 가운데 ${wanted.filter(({ hash }) => store.read(hash) !== null).length}개`);
  }
  return lines;
}

const USAGE = 'usage: node tools/solver-library.js plan | status | flop-sets';

async function main(args) {
  if (args.length === 1 && args[0] === 'plan') { process.stdout.write(`${(await planLines()).join('\n')}\n`); return; }
  if (args.length === 1 && args[0] === 'status') { process.stdout.write(`${(await statusLines()).join('\n')}\n`); return; }
  if (args.length === 1 && args[0] === 'flop-sets') { process.stdout.write(flopSetsSource()); return; }
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
