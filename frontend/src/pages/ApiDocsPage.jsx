import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { fetchOpenApi } from '../api/client';
import CopyButton from '../components/CopyButton';
import ReportError from '../components/ReportError';
import useFetch from '../hooks/useFetch';

const METHOD_STYLE = {
  GET: 'bg-emerald-50 text-emerald-800',
  POST: 'bg-primary-container text-on-primary-container',
  PUT: 'bg-amber-50 text-amber-800',
  PATCH: 'bg-amber-50 text-amber-800',
  DELETE: 'bg-rose-50 text-rose-700',
};
const LINK = 'font-medium text-primary underline hover:no-underline';
const FIELD = 'w-full rounded-lg border border-border bg-surface px-3.5 py-2.5 text-sm text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20';
const KEY_ROLES = ['viewer', 'analyst', 'operator'];
const START = [['start', 'First request'], ['tasks', 'Which endpoint to use'], ['rules', 'How it works'], ['endpoints', 'Find an endpoint']];
const ROLE_LABEL = { viewer: 'Viewer', analyst: 'Analyst', operator: 'Operator', admin: 'Administrator' };

export function operationsOf(document) {
  return Object.entries(document.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({
    ...op, path, method: method.toUpperCase(), role: op['x-role'], apiKey: op['x-api-key'],
  })));
}

function accessText({ role, apiKey }) {
  if (!role) return 'Public';
  if (!apiKey) return `${ROLE_LABEL[role]} sign-in only`;
  return role === 'viewer' ? 'Any API key' : `${ROLE_LABEL[role]} key or above`;
}

export function curlFor(op, origin) {
  const query = op.parameters.filter(p => p.in === 'query' && (p.required || p.example))
    .map(p => `${p.name}=${p.example || `<${p.name}>`}`).join('&');
  const lines = [`curl ${op.method === 'GET' ? '' : `-X ${op.method} `}"${origin}${op.path.replace(/\{(\w+)\}/g, '<$1>')}${query ? `?${query}` : ''}"`];
  if (op.role) lines.push('-H "Authorization: Bearer $RECONCENTRAL_API_KEY"');
  const [type, media] = Object.entries(op.requestBody?.content || {})[0] || [];
  const required = media?.schema.required || [];
  if (type === 'multipart/form-data') {
    for (const name of required) lines.push(media.schema.properties[name].format === 'binary' ? `-F "${name}=@${name === 'pdf' ? 'statement.pdf' : 'report.xlsx'}"` : `-F "${name}=<${name}>"`);
  } else if (type) {
    lines.push('-H "Content-Type: application/json"', `-d '${JSON.stringify(Object.fromEntries(required.map(name => [name, `<${name}>`])))}'`);
  }
  return lines.join(' \\\n  ');
}

function Code({ children }) {
  return (
    <div className="flex items-start gap-2 rounded-lg bg-ink pr-2">
      {/* Focusable so a keyboard can scroll a long line. */}
      <pre tabIndex={0} className="min-w-0 flex-1 overflow-x-auto p-4 font-mono text-xs leading-relaxed text-white"><code>{children}</code></pre>
      <CopyButton text={children} className="mt-2 bg-white/10 text-white hover:bg-white/20" />
    </div>
  );
}

function Fields({ title, fields }) {
  if (!fields.length) return null;
  return (
    <div>
      <h4 className="mb-2 text-sm font-medium text-ink">{title}</h4>
      <dl className="divide-y divide-border rounded-lg border border-border">
        {fields.map(({ name, required, description, options }) => (
          <div key={name} className="grid gap-1 px-3 py-2 sm:grid-cols-[14rem_1fr] sm:gap-4">
            <dt className="min-w-0 break-words font-mono text-xs text-ink">
              {name}{required && <span className="ml-2 font-sans text-xs font-medium text-primary">required</span>}
            </dt>
            <dd className="text-sm text-secondary">{description}{options && ` One of: ${options.join(', ')}.`}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Endpoint({ op, origin, open }) {
  const [type, media] = Object.entries(op.requestBody?.content || {})[0] || [];
  const parameters = where => op.parameters.filter(p => p.in === where)
    .map(p => ({ ...p, options: p.schema.enum }));
  const body = Object.entries(media?.schema.properties || {})
    .map(([name, property]) => ({ name, description: property.description, required: media.schema.required?.includes(name) }));
  return (
    <details id={op.operationId} open={open} className="group scroll-mt-6 border-t border-border first:border-t-0">
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 hover:bg-surface-container-low">
        <span className={`w-16 shrink-0 rounded px-2 py-0.5 text-center text-xs font-medium ${METHOD_STYLE[op.method]}`}>{op.method}</span>
        <span className={`min-w-0 break-all font-mono text-sm text-ink ${op.deprecated ? 'line-through' : ''}`}>{op.path}</span>
        <span className="text-xs text-secondary sm:ml-auto">{op.deprecated ? 'Deprecated' : accessText(op)}</span>
        <span className="w-full text-sm text-secondary">{op.summary}</span>
      </summary>
      <div className="space-y-4 px-4 pb-5 pt-1">
        {op.deprecated && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{op.description}</p>}
        <p className="text-sm text-secondary"><span className="font-medium text-ink">Access:</span> {accessText(op)}{op.role && !op.apiKey ? '. API keys are refused.' : '.'}</p>
        <Fields title="Path" fields={parameters('path')} />
        <Fields title="Query" fields={parameters('query')} />
        <Fields title={type === 'multipart/form-data' ? 'Form fields' : 'JSON body'} fields={body} />
        <div>
          <p className="text-sm text-secondary"><span className="font-medium text-ink">Returns:</span> {op.responses[200].description}</p>
          {op.responses[200]['x-fields'] && <pre className="mt-2 whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-container-low p-3 font-mono text-xs leading-relaxed text-ink">{op.responses[200]['x-fields']}</pre>}
        </div>
        {(op.apiKey || !op.role) && <Code>{curlFor(op, origin)}</Code>}
      </div>
    </details>
  );
}

function Start({ info, origin }) {
  return (
    <section id="start" className="scroll-mt-6 space-y-4">
      <div>
        <h2 className="font-display text-headline-md font-semibold text-ink">Make your first request</h2>
        <p className="mt-2 max-w-[68ch] text-sm text-secondary">{info.description}</p>
      </div>
      <Code>{`curl "${origin}/api/summary?startDate=2026-04-01&endDate=2026-04-30" \\\n  -H "Authorization: Bearer $RECONCENTRAL_API_KEY"`}</Code>
      <div className="rounded-xl border border-primary/20 bg-primary-container/60 p-4">
        <h3 className="text-sm font-medium text-ink">Using an AI agent?</h3>
        <p className="mt-1 max-w-[68ch] text-sm text-secondary">Give it this address. It explains how to call the API and what each endpoint does, as plain text.</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <a href="/llms.txt" className="min-w-0 break-all font-mono text-sm text-primary underline hover:no-underline">{origin}/llms.txt</a>
          <CopyButton text={`${origin}/llms.txt`} label="Copy address" className="bg-primary text-on-primary hover:bg-indigo-dark" />
        </div>
        <p className="mt-3 text-sm text-secondary">
          Also as <a href="/docs.md" className={LINK}>one Markdown page</a> and as an <a href="/api/openapi.json" className={LINK}>OpenAPI file</a> for Postman and code generators.
        </p>
      </div>
    </section>
  );
}

function Tasks({ tasks, onOpen }) {
  return (
    <section id="tasks" className="scroll-mt-6">
      <h2 className="font-display text-headline-md font-semibold text-ink">Which endpoint to use</h2>
      <ul className="mt-3 divide-y divide-border rounded-xl border border-border bg-surface">
        {tasks.map(({ goal, method, path, operationId }) => (
          <li key={operationId}>
            <a href={`#${operationId}`} onClick={onOpen} className="grid gap-x-4 gap-y-0.5 px-4 py-2.5 hover:bg-surface-container-low sm:grid-cols-2">
              <span className="text-sm text-ink">{goal}</span>{' '}
              <span className="min-w-0 break-all font-mono text-xs leading-5 text-primary">{method} {path}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Guide({ guide }) {
  return (
    <section id="rules" className="scroll-mt-6">
      <h2 className="font-display text-headline-md font-semibold text-ink">How it works</h2>
      <div className="mt-4 space-y-6">
        {guide.map(({ title, text, points = [] }) => (
          <div key={title}>
            <h3 className="text-sm font-medium text-ink">{title}</h3>
            {text && <p className="mt-1 max-w-[68ch] text-sm text-secondary">{text}</p>}
            {points.length > 0 && (
              <dl className="mt-2 divide-y divide-border border-y border-border">
                {points.map(([term, meaning]) => (
                  <div key={term} className="grid gap-x-4 gap-y-0.5 py-2 text-sm sm:grid-cols-[10rem_1fr]">
                    <dt className="font-medium text-ink tabular-nums">{term}</dt>
                    <dd className="max-w-[68ch] text-secondary">{meaning}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export default function ApiDocsPage() {
  const { data: document, loading, error, errorStatus, refetch } = useFetch(fetchOpenApi, [], { refetchOnFocus: false });
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [section, setSection] = useState('');
  const origin = window.location.origin;
  const target = useLocation().hash.slice(1);

  useEffect(() => { window.document.title = 'ReconCentral API documentation'; return () => { window.document.title = 'ReconCentral'; }; }, []);
  // The list arrives after the page, so a link to one endpoint is followed once it is there.
  useEffect(() => { if (document && target) window.document.getElementById(target)?.scrollIntoView(); }, [document, target]);

  const operations = useMemo(() => (document ? operationsOf(document) : []), [document]);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const showAll = () => { setSearch(''); setRole(''); setSection(''); };
  const shown = operations.filter(op => {
    if (section && op.tags[0] !== section) return false;
    if (role && op.role && !(op.apiKey && KEY_ROLES.indexOf(op.role) <= KEY_ROLES.indexOf(role))) return false;
    const text = `${op.method} ${op.path} ${op.summary} ${op.tags[0]}`.toLowerCase();
    return words.every(word => text.includes(word));
  });
  const groups = (document?.tags || []).map(tag => ({ ...tag, operations: shown.filter(op => op.tags[0] === tag.name) })).filter(group => group.operations.length);

  return (
    <div className="min-h-screen bg-canvas font-sans text-ink">
      <a href="#docs-main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-on-primary">Skip to content</a>
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-3 px-4 py-5 sm:px-6">
          <div className="w-full min-w-0 sm:w-auto sm:flex-1">
            <h1 className="font-display text-headline-lg font-semibold text-ink">ReconCentral API</h1>
            <p className="mt-0.5 text-sm text-secondary">Orders, returns, settlements and fees of every marketplace, for your own programs and AI agents.</p>
          </div>
          <Link to="/" className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary transition-colors hover:bg-indigo-dark">Open ReconCentral</Link>
        </div>
      </header>

      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-8 sm:px-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <nav aria-label="Sections" className="hidden lg:block">
          <ul className="sticky top-6 max-h-[calc(100vh-3rem)] space-y-0.5 overflow-y-auto text-sm">
            {START.map(([id, label]) => <li key={id}><a href={`#${id}`} className="block rounded-lg px-3 py-1.5 text-secondary hover:bg-surface-container-low hover:text-ink">{label}</a></li>)}
            {groups.map(group => (
              <li key={group.name}>
                <a href={`#${slug(group.name)}`} className="flex justify-between gap-2 rounded-lg px-3 py-1.5 text-secondary hover:bg-surface-container-low hover:text-ink">
                  {group.name}<span className="tabular-nums">{group.operations.length}</span>
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <main id="docs-main" tabIndex={-1} className="min-w-0 space-y-10 outline-none">
          {loading && <p role="status" className="text-sm text-secondary">Loading the documentation…</p>}
          {error && !document && <ReportError msg={error} status={errorStatus} onRetry={refetch} />}
          {document && (
            <>
              <Start info={document.info} origin={origin} />
              <Tasks tasks={document.info['x-tasks']} onOpen={showAll} />
              <Guide guide={document.info['x-guide']} />
              <section id="endpoints" className="scroll-mt-6">
                <h2 className="mb-3 font-display text-headline-md font-semibold text-ink">All endpoints</h2>
                <div className="grid gap-4 sm:grid-cols-[1fr_14rem]">
                  <div className="sm:col-span-2 lg:col-span-1">
                    <label htmlFor="endpoint-search" className="mb-1.5 block text-sm font-medium text-ink">Find an endpoint</label>
                    <input id="endpoint-search" type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="orders, settlement, upload…" className={FIELD} />
                  </div>
                  <div className="lg:hidden">
                    <label htmlFor="endpoint-section" className="mb-1.5 block text-sm font-medium text-ink">Section</label>
                    <select id="endpoint-section" value={section} onChange={event => setSection(event.target.value)} className={FIELD}>
                      <option value="">All sections</option>
                      {document.tags.map(tag => <option key={tag.name}>{tag.name}</option>)}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="endpoint-role" className="mb-1.5 block text-sm font-medium text-ink">Your key</label>
                    <select id="endpoint-role" value={role} onChange={event => setRole(event.target.value)} className={FIELD}>
                      <option value="">Show every endpoint</option>
                      {KEY_ROLES.map(value => <option key={value} value={value}>{ROLE_LABEL[value]} key</option>)}
                    </select>
                  </div>
                </div>
                <p role="status" className="mt-1.5 text-xs text-secondary">{shown.length} of {operations.length} endpoints</p>
              </section>
              {groups.map(group => (
                <section key={group.name} id={slug(group.name)} className="scroll-mt-6">
                  <h2 className="font-display text-headline-md font-semibold text-ink">{group.name}</h2>
                  <p className="mb-3 mt-1 max-w-[68ch] text-sm text-secondary">{group.description}</p>
                  <div className="overflow-hidden rounded-xl border border-border bg-surface">
                    {group.operations.map(op => <Endpoint key={op.operationId} op={op} origin={origin} open={op.operationId === target} />)}
                  </div>
                </section>
              ))}
              {!groups.length && <p className="text-sm text-secondary">No endpoint matches. <button type="button" onClick={showAll} className={LINK}>Show every endpoint</button></p>}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
