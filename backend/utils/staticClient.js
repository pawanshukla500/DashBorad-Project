import fs from 'fs';
import path from 'path';
import express from 'express';

// Vite emits content-hashed bundles under /assets. Their names change on every
// release, so they can be cached forever; index.html must always revalidate so
// a returning browser picks up the new chunk names right after a deploy.
const HASHED_ASSET_PREFIX = '/assets/';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'no-cache';

function isHashedAssetPath(urlPath) {
  return urlPath.startsWith(HASHED_ASSET_PREFIX);
}

// A request for something that looks like a file (has an extension) must never
// be answered with index.html: the browser would get HTML where it expected a
// JS module and the page dies with "Failed to fetch dynamically imported module"
// instead of a clean 404 that the client can recover from by reloading.
// Dotfile names count too, so a scanner is never told 200 for a file that is not there.
function looksLikeFile(urlPath) {
  return path.posix.basename(urlPath).includes('.');
}

/**
 * Serve the built React client with release-safe caching and an SPA fallback.
 * Returns false when the build directory does not exist.
 */
export function mountClient(app, clientDist) {
  if (!clientDist || !fs.existsSync(clientDist)) return false;
  const indexHtml = path.join(clientDist, 'index.html');

  app.use(express.static(clientDist, {
    index: false,
    setHeaders(res, filePath) {
      const rel = `/${path.relative(clientDist, filePath).split(path.sep).join('/')}`;
      res.setHeader('Cache-Control', isHashedAssetPath(rel) ? IMMUTABLE : REVALIDATE);
    },
  }));

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/health') return next();
    if (isHashedAssetPath(req.path) || looksLikeFile(req.path)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(404).type('text/plain').send('Not found');
    }
    res.setHeader('Cache-Control', REVALIDATE);
    return res.sendFile(indexHtml);
  });
  return true;
}
