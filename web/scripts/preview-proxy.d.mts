import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export class PreviewHttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string);
}

export const MIME_TYPES: Record<string, string>;

export function parseArgs(argv: string[]): {
  host: string;
  port: number;
  dir: string;
  insecure: boolean;
};

export function resolveStaticFile(distDir: string, rawPathname: string): string;

export function serveStaticFile(
  distDir: string,
  req: IncomingMessage,
  res: ServerResponse,
): void;

export function createPreviewServer(options?: {
  dir?: string;
  insecure?: boolean;
}): Server;
