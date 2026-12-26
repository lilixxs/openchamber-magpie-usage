// Pure Node raw TCP HTTP test helper. Does not import from `src/` or `bun:test`
// so both source tests and isolated bundle tests can share it without pulling
// source modules into bundle test runs. Not a test file, so `bun test` does not
// collect it.
import net from 'node:net';

export type RawHttpResponse = {
  status: number;
  body: string;
};

export type MalformedTargetRequests = {
  get: string;
  post: string;
};

export const sendRawHttp = (port: number, rawRequest: string): Promise<RawHttpResponse> =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks);
      const split = raw.indexOf('\r\n\r\n');
      const head = (split === -1 ? raw : raw.subarray(0, split)).toString('utf8');
      const bodyBuf = split === -1 ? Buffer.alloc(0) : raw.subarray(split + 4);
      const match = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
      let body: string;
      if (/^transfer-encoding:\s*chunked\b/im.test(head)) {
        const parts: Buffer[] = [];
        let offset = 0;
        while (offset < bodyBuf.length) {
          const lineEnd = bodyBuf.indexOf('\r\n', offset);
          if (lineEnd === -1) break;
          const sizeHex = bodyBuf.subarray(offset, lineEnd).toString('ascii').split(';')[0] ?? '';
          const size = Number.parseInt(sizeHex.trim(), 16);
          if (!Number.isFinite(size) || size <= 0) break;
          const start = lineEnd + 2;
          parts.push(bodyBuf.subarray(start, start + size));
          offset = start + size + 2;
        }
        body = Buffer.concat(parts).toString('utf8');
      } else {
        body = bodyBuf.toString('utf8');
      }
      resolve({ status: match ? Number(match[1]) : 0, body });
    });
  });

export const buildMalformedTargetRequests = (token: string): MalformedTargetRequests => {
  const postBody = JSON.stringify({ order: ['a'] });
  return {
    get:
      'GET //[::1 HTTP/1.1\r\n' +
      'Host: 127.0.0.1\r\n' +
      `Authorization: Bearer ${token}\r\n` +
      'Connection: close\r\n\r\n',
    post:
      'POST //[::1 HTTP/1.1\r\n' +
      'Host: 127.0.0.1\r\n' +
      `Authorization: Bearer ${token}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(postBody)}\r\n` +
      'Connection: close\r\n\r\n' +
      postBody,
  };
};
