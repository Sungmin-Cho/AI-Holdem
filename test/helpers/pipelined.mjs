// Several requests in one write on one connection (HTTP/1.1 pipelining): the server hears them in the same turn of its event
// loop, in this order, and answers in this order.
import net from 'node:net';

/**
 * `requests`: `{ method, path, headers, body }`, the body an object sent as JSON. Resolves with their answers, in order, each
 * `{ status, text }`. Rejects when the connection ends before all of them are there, or when they are not there in `ms`.
 * `onAnswers(n)` is told how many are there each time more of them has come.
 */
export function pipelined(port, requests, { ms = 60_000, onAnswers = () => {} } = {}) {
  const answers = (text) => {
    const out = [];
    for (let at = 0; ;) {
      const head = text.indexOf('\r\n\r\n', at);
      if (head < 0) return out;
      const lines = text.slice(at, head).split('\r\n');
      const length = Number(/content-length: *(\d+)/i.exec(lines.join('\n'))?.[1] ?? 0);
      if (text.length < head + 4 + length) return out;
      out.push({ status: Number(lines[0].split(' ')[1]), text: text.slice(head + 4, head + 4 + length) });
      at = head + 4 + length;
    }
  };
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    const end = (settle, value) => { clearTimeout(timer); socket.destroy(); settle(value); };
    const short = (why) => end(reject, new Error(`${why} with ${answers(text).length} of ${requests.length} answers`));
    const timer = setTimeout(() => short(`${ms} ms went by`), ms);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { text += chunk; const got = answers(text); onAnswers(got.length); if (got.length === requests.length) end(resolve, got); });
    socket.on('error', (error) => end(reject, error));
    socket.on('close', () => short('the connection ended'));
    socket.write(requests.map(({ method = 'GET', path, headers = {}, body }) => {
      const data = body === undefined ? '' : JSON.stringify(body);
      const all = { host: '127.0.0.1', ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) };
      return `${method} ${path} HTTP/1.1\r\n${Object.entries(all).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n${data}`;
    }).join(''));
  });
}
