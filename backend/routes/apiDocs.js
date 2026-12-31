import fs from 'node:fs';
import path from 'node:path';
import { openApiDocument } from '../services/apiCatalog.js';
import { overviewMarkdown, referenceMarkdown, sectionMarkdown } from '../services/apiMarkdown.js';

/** The address in the examples and links; relative links when the Host header is not a plain host name. */
const originOf = req => (/^[\w.-]+(:\d+)?$/.test(req.get('host') || '') ? `${req.protocol}://${req.get('host')}` : '');
const escapeHtml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function sendMarkdown(res, text) {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('text/markdown').send(text);
}

/**
 * The public API documentation: endpoints and field names, never data, so none of it needs a sign-in or the database.
 * People get the page the React app draws at /docs. A program that asks for Markdown there gets Markdown, and one that reads
 * the HTML without running scripts finds the same text inside it; a browser hides that text until React replaces it.
 */
export function mountApiDocs(app, clientDist) {
  app.get('/api/openapi.json', (_req, res) => res.json(openApiDocument));
  app.get('/llms.txt', (req, res) => sendMarkdown(res, overviewMarkdown(originOf(req))));
  app.get('/docs.md', (req, res) => sendMarkdown(res, referenceMarkdown(originOf(req))));
  app.get('/docs/:section.md', (req, res) => {
    const text = sectionMarkdown(originOf(req), req.params.section);
    return text ? sendMarkdown(res, text) : res.status(404).type('text/plain').send(`There is no such section. See ${originOf(req)}/llms.txt`);
  });

  const indexHtml = path.join(clientDist, 'index.html');
  const page = fs.existsSync(indexHtml) ? fs.readFileSync(indexHtml, 'utf8') : null;
  app.get('/docs', (req, res, next) => {
    res.vary('Accept');
    const overview = overviewMarkdown(originOf(req));
    if (req.accepts(['html', 'text/markdown']) === 'text/markdown') return sendMarkdown(res, overview);
    if (!page) return next();
    res.setHeader('Cache-Control', 'no-cache');
    return res.type('html').send(page
      .replace(/<title>.*?<\/title>/, () => `<title>ReconCentral API documentation</title>
    <meta name="description" content="${openApiDocument.info.summary}" />
    <link rel="alternate" type="text/markdown" href="/llms.txt" title="API documentation as Markdown" />
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400&display=swap" />
    <style>#root > pre { white-space: pre-wrap; margin: 2rem; } @media (scripting: enabled) { #root > pre { display: none; } }</style>`)
      .replace('<div id="root"></div>', () => `<div id="root"><pre><code>${escapeHtml(overview)}</code></pre></div>`));
  });
}
