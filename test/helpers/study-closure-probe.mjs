// Child of test/study-code-version.test.js: loads the study service's entry under a resolve hook, exercises the lazy
// edges (a lab request, the replay route), and leaves what Node actually resolved in RECORD_OUT. Run on its own (the test
// runner also finds files of this folder) it does nothing: it needs the environment its parent test gives it.
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

if (process.env.RECORDER) {
  const root = process.env.ROOT;
  register(process.env.RECORDER, pathToFileURL(`${root}/`), { data: { out: process.env.RECORD_OUT } });
  await import(pathToFileURL(path.join(root, 'tools/study-service.js')).href);
  const { startDrillServer } = await import(pathToFileURL(path.join(root, 'tools/drill-server.js')).href);
  const server = await startDrillServer({ storeDir: process.env.STORE, token: 'probe-token' });
  try {
    for (const route of ['/api/lab/presets', '/api/lab/gate', '/api/replays/games', '/api/report', '/api/summary', '/api/current']) {
      const response = await fetch(`http://127.0.0.1:${server.port}${route}`, { headers: { 'x-drill-token': 'probe-token' } });
      await response.arrayBuffer();
    }
  } finally { await server.close(); }
}
