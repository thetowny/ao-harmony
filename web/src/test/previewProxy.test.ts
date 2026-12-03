import fs from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPreviewServer, resolveStaticFile } from '../../scripts/preview-proxy.mjs';

function requestRaw(
  port: number,
  rawPath: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: rawPath, method: 'GET' },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

describe('P0-10/P0-11 standalone preview server path boundary and decode errors', () => {
  let tempRoot = '';
  let distDir = '';
  let siblingDir = '';
  let server: Server | null = null;
  let port = 0;

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-preview-'));
    distDir = path.join(tempRoot, 'dist');
    siblingDir = path.join(tempRoot, 'dist-evil');
    fs.mkdirSync(distDir);
    fs.mkdirSync(siblingDir);
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html>ok</html>');
    fs.writeFileSync(path.join(distDir, 'app.js'), 'console.log("ok");');
    fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'TOP_SECRET');
    server = createPreviewServer({ dir: distDir });
    port = await listen(server!);
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
        (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      });
      server = null;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('serves files inside the real dist root', async () => {
    const response = await requestRaw(port, '/app.js');
    expect(response.status).toBe(200);
    expect(response.body).toContain('console.log');
  });

  it('rejects sibling directories that only share the dist string prefix', async () => {
    // resolveStaticFile is the unit boundary; the HTTP path is also exercised.
    expect(() => resolveStaticFile(distDir, '/../dist-evil/secret.txt')).toThrow(/Forbidden/);

    for (const rawPath of [
      '/%2e%2e/dist-evil/secret.txt',
      '/..%2fdist-evil%2fsecret.txt',
      '/%2e%2e%2fdist-evil%2fsecret.txt',
    ]) {
      const response = await requestRaw(port, rawPath);
      expect(response.status).toBe(403);
      expect(response.body).not.toContain('TOP_SECRET');
    }
  });

  it('returns 400 for malformed percent-encoding and keeps the server alive', async () => {
    const malformed = await requestRaw(port, '/%E0%A4%A');
    expect(malformed.status).toBe(400);

    const after = await requestRaw(port, '/app.js');
    expect(after.status).toBe(200);
    expect(after.body).toContain('console.log');
  });

  it('never lets a decoded path escape through a directory traversal', async () => {
    fs.writeFileSync(path.join(tempRoot, 'outside.txt'), 'OUTSIDE');
    const response = await requestRaw(port, '/%2e%2e/outside.txt');
    expect([403, 404]).toContain(response.status);
    expect(response.body).not.toContain('OUTSIDE');
  });
});
