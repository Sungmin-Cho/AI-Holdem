// The command line of the precomputed library (#577).
//
//   node tools/solver-library.js plan        what each bundle holds, how long it may take and what this machine allows
//   node tools/solver-library.js status      where the library is on this machine, what it takes and what of each bundle is there
//   node tools/solver-library.js verify      whether what is there is whole; `verify <file>` looks at a file as `import` would
//   node tools/solver-library.js export <bundle | all> <file>.p8lx '/abs/store'   writes what is solved to a file, through the gate of that store
//   node tools/solver-library.js import <file>   keeps such a file beside what this machine solved
//   node tools/solver-library.js flop-sets   prints training/solver/library/flop-sets.js, picked anew (it is committed)
//
// None solves anything: a bundle is solved by the study service.
import fs from 'node:fs';
import path from 'node:path';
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
  const { items, imports, bytes } = store.used();
  const lines = [`폴더: ${folder}`, `쓴 용량: ${(bytes / 1e6).toFixed(1)}MB, 푼 항목 ${items}개, 가져온 파일 ${imports}개 (한도 ${LIBRARY_STORE.maxBytes / 1e9}GB)`, ''];
  for (const bundle of BUNDLES) {
    const wanted = bundleItems(bundle, labChart);
    lines.push(`${bundle.name} (${bundle.id}): ${wanted.length}개 가운데 ${wanted.filter(({ hash }) => store.read(hash) !== null).length}개`);
  }
  return lines;
}

const FILE_FAULTS = { size: '크기가 맞지 않습니다', form: '이 프로그램의 라이브러리 파일이 아닙니다', sum: '파일이 손상되었습니다', order: '항목의 순서가 맞지 않습니다', unknown: '이 버전이 모르는 항목입니다', content: '항목이 온전하지 않습니다' };
const FAULTS = {
  LIBRARY_FILE_UNREADABLE: '파일을 읽을 수 없습니다. 보통 파일의 경로를 적어 주세요(링크는 받지 않습니다).',
  LIBRARY_FULL: '라이브러리 폴더에 자리가 모자라 받지 않았습니다. 있던 것은 그대로입니다.',
  LIBRARY_NOT_WRITTEN: '라이브러리 폴더에 쓰지 못했습니다. 디스크의 빈 자리와 권한을 확인해 주세요.',
  LIBRARY_NO_BUNDLE: '그런 묶음이 없습니다. `plan`이 묶음의 이름을 보여 줍니다. 모두 내보내려면 all이라고 적어 주세요.',
  LIBRARY_NO_STORE: '학습실을 연 적이 있는 store의 절대 경로를 적어 주세요.',
  LIBRARY_FILE_NAME: '파일의 이름은 .p8lx로 끝나야 하고 이름에 `:`을 쓸 수 없습니다.',
  LIBRARY_FILE_EXISTS: '그 이름의 파일이 이미 있습니다. 덮어쓰지 않습니다.',
  LIBRARY_FILE_IN_STORE: '게임 기록이 있는 store나 라이브러리 폴더 안에는 쓰지 않습니다. 다른 폴더를 적어 주세요.',
  LIBRARY_EMPTY: '그 묶음에 푼 것이 없습니다.',
  LIBRARY_FILE_NOT_WRITTEN: '그 자리에 파일을 쓰지 못했습니다. 폴더가 있는지, 쓸 수 있는지, 디스크에 자리가 있는지 확인해 주세요.',
  GRID_LOCKED: '평가·재평가·일반화 연습이 진행 중이라 내보내지 않았습니다. 끝난 뒤에 다시 해 주세요.',
  STUDY_BUSY: '연습의 상태를 확인할 수 없어 내보내지 않았습니다. 잠시 뒤에 다시 해 주세요.',
  LOCKED: '학습실이 바빠 내보내지 못했습니다. 잠시 뒤에 다시 해 주세요.',
};
/** A refusal in words. Any other error is not one, and is thrown as it is. */
export function faultLine(error) {
  if (error?.code === 'LIBRARY_FILE_INVALID') return `받지 않았습니다: ${error.item === null ? '' : `${error.item}번째 항목 — `}${FILE_FAULTS[error.why]}.`;
  if (Object.hasOwn(FAULTS, error?.code ?? '')) return FAULTS[error.code];
  throw error;
}
/** What `verify`, `export` and `import` say, line by line; `dir` is the library's folder. Throws what tools/library-files.js throws. */
export async function filesLines(command, args, { dir } = {}) {
  const { checkFile, exportLibrary, importLibrary, verifyLibrary } = await import('./library-files.js');
  const { createLibraryStore, libraryDir } = await import('./library-store.js');
  const folder = dir ?? libraryDir();
  const store = createLibraryStore({ dir: folder });
  if (command === 'export') {
    const [bundle, file, storeDir] = args;
    const { items, bytes } = await exportLibrary({ bundle, file, storeDir, dir: folder });
    return [`항목 ${items}개를 내보냈습니다(${(bytes / 1e6).toFixed(1)}MB). 기준표의 레인지가 담겨 있어, 그 차트를 본 것으로 기록했습니다.`];
  }
  if (command === 'import') {
    const { items } = importLibrary({ file: args[0], store });
    return [`항목 ${items}개가 든 파일을 가져왔습니다. 이 컴퓨터가 푼 것과 섞지 않습니다.`, '형식과 해시만 확인했습니다. 값이 맞는지는 다시 풀어 보아야 압니다.'];
  }
  if (args.length === 1) return [`항목 ${checkFile({ file: args[0] })}개가 모두 온전합니다. 값이 맞는지는 다시 풀어 보아야 압니다.`];
  const { items, whole, imports } = verifyLibrary({ store });
  return [`푼 항목: 파일 ${items}개 가운데 ${whole}개가 온전합니다.${items > whole ? ` ${items - whole}개는 손상되었거나 다른 버전의 것이라 쓰지 않습니다.` : ''}`,
    ...imports.map(({ id, items: n, whole: all, same, other }) => `가져온 파일 ${id.slice(0, 12)}: ${!all ? '온전하지 않아 쓰지 않습니다.' : `항목 ${n}개가 모두 온전합니다. ${
      same + other === 0 ? '이 컴퓨터도 푼 항목이 없어 값을 견주지 못했습니다.' : `이 컴퓨터도 푼 ${same + other}개 가운데 ${same}개의 값이 같습니다.${other > 0 ? ` 다른 ${other}개는 어느 쪽인가 틀렸습니다.` : ''}`}`}`)];
}

const USAGE = `usage: node tools/solver-library.js plan | status | verify [<file>] | flop-sets
       node tools/solver-library.js export <bundle | all> <file>.p8lx '/abs/store'
       node tools/solver-library.js import <file>`;
const FILES = { verify: [0, 1], export: [3, 3], import: [1, 1] };

async function main(args) {
  if (args.length === 1 && args[0] === 'plan') { process.stdout.write(`${(await planLines()).join('\n')}\n`); return; }
  if (args.length === 1 && args[0] === 'status') { process.stdout.write(`${(await statusLines()).join('\n')}\n`); return; }
  if (args.length === 1 && args[0] === 'flop-sets') { process.stdout.write(flopSetsSource()); return; }
  const [command, ...rest] = args;
  const counts = Object.hasOwn(FILES, command ?? '') ? FILES[command] : null;
  if (counts !== null && rest.length >= counts[0] && rest.length <= counts[1]) {
    try { process.stdout.write(`${(await filesLines(command, rest)).join('\n')}\n`); } catch (error) { process.stderr.write(`${faultLine(error)}\n`); process.exitCode = 1; }
    return;
  }
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
