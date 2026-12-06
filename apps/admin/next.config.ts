import { join } from 'node:path';
import type { NextConfig } from 'next';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

/**
 * Security review, 6 Dec 2026 (T151). Scripts and API calls only from this
 * site, so injected code cannot load outside scripts or send data elsewhere.
 * Next.js needs inline scripts; the dev server also needs eval. PDFs open as
 * blob: pages, so the PDF viewer stays allowed.
 */
const CSP = [
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'"}`,
  "connect-src 'self'",
  "object-src 'self' blob:",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@voltneo/shared'],
  // The server image (deploy/admin.Dockerfile) runs the self-contained build.
  ...(process.env.NEXT_OUTPUT === 'standalone'
    ? { output: 'standalone' as const, outputFileTracingRoot: join(__dirname, '../..') }
    : {}),
  // The panel calls the API on its own origin (/v1/...), so the refresh-token
  // cookie stays first-party and SameSite=Strict works.
  async rewrites() {
    return [{ source: '/v1/:path*', destination: `${API_URL}/v1/:path*` }];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'Content-Security-Policy', value: CSP },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
          },
        ],
      },
    ];
  },
};

export default config;
