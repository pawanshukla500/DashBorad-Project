import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link, useLocation } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { fetchOpenApi } from '../api/client';
import CopyButton from '../components/CopyButton';
import ReportError from '../components/ReportError';
import useFetch from '../hooks/useFetch';

const METHOD_STYLE = { GET: 'text-emerald-700', POST: 'text-primary', PUT: 'text-amber-800', PATCH: 'text-amber-800', DELETE: 'text-rose-700' };
const LINK = 'font-medium text-primary underline underline-offset-2 hover:no-underline';
const FIELD = 'w-full rounded-lg border border-border bg-surface px-3 py-2 text-base text-ink placeholder:text-secondary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 lg:text-sm';
const PROSE = 'max-w-[68ch] text-base leading-relaxed text-secondary';
// Clears the bar that stays at the top on phones.
const ANCHOR = 'scroll-mt-20 lg:scroll-mt-0';
const KEY_ROLES = ['viewer', 'analyst', 'operator'];
const ROLE_LABEL = { viewer: 'Viewer', analyst: 'Analyst', operator: 'Operator', admin: 'Administrator' };

const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export function operationsOf(document) {
  return Object.entries(document.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({
    ...op, path, method: method.toUpperCase(), role: op['x-role'], apiKey: op['x-api-key'],
  })));
}

function accessText({ role, apiKey }) {
  if (!role) return 'No key needed';
  if (!apiKey) return `${ROLE_LABEL[role]} sign-in only`;
  return role === 'viewer' ? 'Any key' : `${ROLE_LABEL[role]} key${role === 'operator' ? '' : ' or above'}`;
}

export function curlFor(op, origin) {
  const query = op.parameters.filter(p => p.in === 'query' && (p.required || p.example)).map(p => `${p.name}=${p.example || `<${p.name}>`}`);
  const url = `${origin}${op.path.replace(/\{(\w+)\}/g, '<$1>')}`;
  // -G puts each -d in the address. Other methods keep -d for the body, so there the address holds the query itself.
  const lines = op.method === 'GET'
    ? [`curl ${query.length ? '-G ' : ''}"${url}"`, ...query.map(pair => `-d "${pair}"`)]
    : [`curl -X ${op.method} "${url}${query.length ? `?${query.join('&')}` : ''}"`];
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

/** The compact field notation of the API document, one field on each line and every type written out. */
export function fieldTree(notation) {
  let depth = 0;
  const line = () => `\n${'  '.repeat(depth)}`;
  return notation.replace(/\s+/g, ' ').replace(/\{…\}|\{ | \}|, /g, token => {
    if (token === '{ ') { depth += 1; return `{${line()}`; }
    if (token === ' }') { depth -= 1; return `${line()}}`; }
    return token === ', ' ? line() : token;
  }).replace(/^( *(?:<name>|\w+))$/gm, '$1: text');
}

/** Text of the API document, with its `names` set as code. */
const withCode = text => text.split(/`([^`]+)`/).map((part, index) => (index % 2 ? <code key={index} className="whitespace-nowrap font-mono text-[0.875em] text-ink">{part}</code> : part));

function Panel({ title, label = title, copy, wrap, children }) {
  return (
    <figure className="overflow-hidden rounded-xl bg-ink">
      <figcaption className="flex min-h-10 items-center justify-between gap-3 border-b border-white/10 py-1 pl-4 pr-1.5 text-xs font-medium text-white/80">
        {title}
        {copy && <CopyButton text={copy} className="text-white/80 hover:bg-white/10 hover:text-white focus-visible:-outline-offset-2 focus-visible:outline-white" />}
      </figcaption>
      {/* Focusable so a keyboard can scroll it. Ligatures would draw // and -> as one sign. */}
      <pre tabIndex={0} role="region" aria-label={label} className={`max-h-[28rem] overflow-auto focus-visible:-outline-offset-2 focus-visible:outline-white p-4 font-mono text-[13px] leading-relaxed text-white [font-variant-ligatures:none] ${wrap ? 'whitespace-pre-wrap break-words' : ''}`}><code>{children}</code></pre>
    </figure>
  );
}

function Fields({ title, fields }) {
  if (!fields.length) return null;
  return (
    <div>
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      <dl className="mt-2 divide-y divide-border border-t border-border">
        {fields.map(({ name, required, description, options }) => (
          <div key={name} className="py-3">
            <dt className="break-words font-mono text-[13px] font-medium text-ink">
              {name}{required && <span className="ml-2 font-sans text-xs text-primary">required</span>}
            </dt>
            <dd className="mt-1 text-sm leading-relaxed text-secondary">{description}{options && ` One of: ${options.join(', ')}.`}</dd>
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
  const { description, 'x-fields': fields } = op.responses[200];
  const callable = op.apiKey || !op.role;
  const request = curlFor(op, origin);
  return (
    <details id={op.operationId} open={open} className={`group border-t border-border ${ANCHOR}`}>
      <summary className="-mx-3 flex cursor-pointer list-none items-start gap-3 rounded-lg px-3 py-4 transition-colors hover:bg-surface-container-low [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-secondary transition-transform group-open:rotate-90" />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className={`font-mono text-[13px] font-medium ${METHOD_STYLE[op.method]}`}>{op.method}</span>
            <span className={`min-w-0 break-all font-mono text-sm font-medium text-ink ${op.deprecated ? 'line-through' : ''}`}>{op.path}</span>
            <span className="text-xs text-secondary sm:ml-auto">{op.deprecated && 'Deprecated · '}{accessText(op)}</span>
          </span>
          <span className="mt-1 block text-sm leading-relaxed text-secondary">{op.summary}</span>
        </span>
      </summary>
      <div className="grid gap-8 pb-10 pt-2 sm:pl-8 xl:grid-cols-2 xl:gap-12">
        <div className="min-w-0 space-y-6">
          {op.deprecated && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm leading-relaxed text-amber-800">{op.description}</p>}
          {!callable && <p className="text-sm leading-relaxed text-secondary">For someone signed in to ReconCentral. API keys are refused.</p>}
          <Fields title="Path" fields={parameters('path')} />
          <Fields title="Query" fields={parameters('query')} />
          <Fields title={type === 'multipart/form-data' ? 'Form fields' : 'JSON body'} fields={body} />
          {!op.parameters.length && !body.length && <p className="text-sm text-secondary">Takes no parameters.</p>}
        </div>
        <div className="min-w-0 space-y-4 self-start xl:sticky xl:top-6">
          {callable && <Panel title="Request" label={`Request: ${op.method} ${op.path}`} copy={request}>{request}</Panel>}
          <p className="text-sm leading-relaxed text-secondary"><span className="font-semibold text-ink">Returns</span> {withCode(description)}</p>
          {fields && (
            <Panel title="Response fields" label={`Response fields: ${op.method} ${op.path}`}>
              {fieldTree(fields).split(/(: (?:text|number|boolean))$/m).map((part, index) => (index % 2 ? <span key={index} className="text-primary-fixed-dim">{part}</span> : part))}
            </Panel>
          )}
        </div>
      </div>
    </details>
  );
}

/** One part of the guide, with its example beside the words when there is room. */
function Topic({ id, title, example, children }) {
  return (
    <section id={id} className={`border-t border-border py-12 ${example ? 'grid gap-6 xl:grid-cols-2 xl:gap-12' : ''} ${ANCHOR}`}>
      <div className="min-w-0 space-y-3">
        <h2 className="font-display text-headline-lg text-ink">{title}</h2>
        {children}
      </div>
      {example && <div className="min-w-0">{example}</div>}
    </section>
  );
}

function Guide({ info, origin, onOpen }) {
  const agentPrompt = `Read ${origin}/llms.txt, then use the ReconCentral API to answer my questions. The API key is in the environment variable RECONCENTRAL_API_KEY.`;
  const example = `curl -G "${origin}/api/summary" \\
  -d "startDate=2026-04-01" \\
  -d "endDate=2026-04-30" \\
  -H "Authorization: Bearer $RECONCENTRAL_API_KEY"`;
  return (
    <>
      <Topic id="start" title="Make your first request" example={<Panel title="Sales, returns and fees of one month" copy={example}>{example}</Panel>}>
        <p className={PROSE}>{withCode(info.description)}</p>
      </Topic>
      <Topic id="agents" title="Use it with an AI agent" example={<Panel title="Give this to your agent" copy={agentPrompt} wrap>{agentPrompt}</Panel>}>
        <p className={PROSE}>
          <a href="/llms.txt" className={LINK}>{origin.replace(/^https?:\/\//, '')}/llms.txt</a> explains the whole API as plain text: how to call it, its limits and what each endpoint does.
        </p>
        <p className={PROSE}>
          The full reference is also <a href="/docs.md" className={LINK}>one Markdown page</a> and an <a href="/api/openapi.json" className={LINK}>OpenAPI file</a> for Postman and code generators.
        </p>
      </Topic>
      <Topic id="tasks" title="Which endpoint to use">
        <ul className="grid xl:grid-cols-2 xl:gap-x-12">
          {info['x-tasks'].map(({ goal, method, path, operationId }) => (
            <li key={operationId} className="border-t border-border">
              <a href={`#${operationId}`} onClick={onOpen} className="-mx-3 block rounded-lg px-3 py-3 transition-colors hover:bg-surface-container-low">
                <span className="block text-base text-ink">{goal}</span>{' '}
                <span className="mt-0.5 block break-all font-mono text-[13px] text-primary">{method} {path}</span>
              </a>
            </li>
          ))}
        </ul>
      </Topic>
      {info['x-guide'].map(({ title, text, points }) => (
        <Topic key={title} id={`guide-${slug(title)}`} title={title}>
          {text && <p className={PROSE}>{withCode(text)}</p>}
          {points && (
            <dl className="divide-y divide-border border-t border-border">
              {points.map(([term, meaning]) => (
                <div key={term} className="grid gap-x-8 gap-y-1 py-3 sm:grid-cols-[11rem_1fr]">
                  <dt className="text-base font-medium leading-relaxed text-ink tabular-nums">{term}</dt>
                  <dd className={PROSE}>{withCode(meaning)}</dd>
                </div>
              ))}
            </dl>
          )}
        </Topic>
      ))}
    </>
  );
}

/** The id of the part being read, for the contents list. */
function useCurrentPart(ids) {
  const [current, setCurrent] = useState(null);
  const list = ids.join(' ');
  useEffect(() => {
    const parts = list.split(' ');
    const update = () => {
      const page = window.document.documentElement;
      const atEnd = page.scrollTop > 0 && page.scrollTop + window.innerHeight >= page.scrollHeight - 2;
      const passed = parts.filter(id => window.document.getElementById(id)?.getBoundingClientRect().top < 160);
      setCurrent((atEnd ? parts : passed).at(-1) || parts[0]);
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [list]);
  useEffect(() => { window.document.getElementById(`to-${current}`)?.scrollIntoView?.({ block: 'nearest' }); }, [current]);
  return current;
}

function ContentsList({ title, items, current, onOpen }) {
  return (
    <div>
      <p className="px-3 text-xs font-semibold text-ink">{title}</p>
      <ul className="mt-1.5 space-y-px">
        {items.map(({ id, label, count }) => (
          <li key={id}>
            <a
              id={`to-${id}`}
              href={`#${id}`}
              onClick={onOpen}
              aria-current={id === current ? 'location' : undefined}
              className={`flex justify-between gap-2 rounded-lg px-3 py-1.5 text-sm transition-colors ${id === current ? 'bg-primary-container font-medium text-on-primary-container' : 'text-secondary hover:bg-surface-container hover:text-ink'}`}
            >
              {label}{count !== undefined && <span className="tabular-nums">{count}</span>}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Follows the page on its own, so that scrolling does not redraw every endpoint. */
function Contents({ guide, groups, onOpenGuide, onOpenGroup, reading }) {
  const current = useCurrentPart(reading);
  return (
    <nav aria-label="Contents" className="space-y-6 lg:min-h-0 lg:overflow-y-auto lg:px-2 lg:pb-8">
      <ContentsList title="Guide" items={guide} current={current} onOpen={onOpenGuide} />
      <ContentsList title="Endpoints" items={groups} current={current} onOpen={onOpenGroup} />
    </nav>
  );
}

export default function ApiDocsPage() {
  const { data: document, loading, error, errorStatus, refetch } = useFetch(fetchOpenApi, [], { refetchOnFocus: false });
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [menu, setMenu] = useState(false); // The contents list, on phones.
  const menuButton = useRef(null);
  const origin = window.location.origin;
  const target = useLocation().hash.slice(1);

  useEffect(() => { window.document.title = 'ReconCentral API documentation'; return () => { window.document.title = 'ReconCentral'; }; }, []);
  // The list arrives after the page, so a link to one endpoint is followed once it is there.
  useEffect(() => { if (document && target) window.document.getElementById(target)?.scrollIntoView(); }, [document, target]);
  // Results replace the guide, so they are read from the top.
  const filtering = Boolean(search.trim() || role);
  useEffect(() => { if (filtering) window.document.getElementById('docs-main').scrollIntoView?.(); }, [filtering, search, role]);

  const operations = useMemo(() => (document ? operationsOf(document) : []), [document]);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = operations.filter(op => {
    if (role && op.role && !(op.apiKey && KEY_ROLES.indexOf(op.role) <= KEY_ROLES.indexOf(role))) return false;
    const text = `${op.method} ${op.path} ${op.summary} ${op.tags[0]}`.toLowerCase();
    return words.every(word => text.includes(word));
  });
  const groups = (document?.tags || []).map(tag => ({ ...tag, id: slug(tag.name), operations: shown.filter(op => op.tags[0] === tag.name) })).filter(group => group.operations.length);
  const guide = document ? [
    { id: 'start', label: 'First request' }, { id: 'agents', label: 'AI agents' }, { id: 'tasks', label: 'Which endpoint to use' },
    ...document.info['x-guide'].map(({ title }) => ({ id: `guide-${slug(title)}`, label: title })),
  ] : [];
  const showAll = () => { setSearch(''); setRole(''); setMenu(false); };
  // Drawn before the browser follows the link, which the filters may be hiding.
  const openHidden = () => flushSync(showAll);

  return (
    <div className="min-h-screen bg-surface font-sans text-ink lg:grid lg:grid-cols-[17rem_minmax(0,1fr)]">
      <a href="#docs-main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-on-primary">Skip to content</a>

      <div className="max-lg:contents lg:sticky lg:top-0 lg:flex lg:h-screen lg:flex-col lg:border-r lg:border-border lg:bg-canvas">
        <div className="flex items-center justify-between gap-4 px-4 pt-4 sm:px-8 lg:px-5 lg:pt-6">
          <a href="#docs-main" className="font-display text-base font-semibold text-ink">ReconCentral</a>
          <Link to="/" className="text-sm font-medium text-primary hover:underline">Open the app</Link>
        </div>
        <div className="z-20 max-lg:sticky max-lg:top-0 max-lg:border-b max-lg:border-border max-lg:bg-surface lg:flex lg:min-h-0 lg:flex-1 lg:flex-col" onKeyDown={event => { if (event.key === 'Escape' && menu) { setMenu(false); menuButton.current.focus(); } }}>
          <div className="flex gap-2 px-4 py-3 sm:px-8 lg:px-5">
            <label htmlFor="endpoint-search" className="sr-only">Find an endpoint</label>
            <input id="endpoint-search" type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Find an endpoint" autoComplete="off" className={`${FIELD} min-w-0`} />
            <button ref={menuButton} type="button" aria-expanded={menu} aria-controls="docs-contents" onClick={() => setMenu(!menu)} className="shrink-0 rounded-lg border border-border px-3 text-sm font-medium text-ink lg:hidden">Contents</button>
          </div>
          <div id="docs-contents" className={`space-y-6 max-lg:absolute max-lg:inset-x-0 max-lg:top-full max-lg:max-h-[70vh] max-lg:overflow-y-auto max-lg:border-b max-lg:border-border max-lg:bg-surface max-lg:px-1 max-lg:py-4 max-lg:shadow-card sm:max-lg:px-5 lg:flex lg:min-h-0 lg:flex-col ${menu ? '' : 'max-lg:hidden'}`}>
            <div className="px-3 lg:px-5">
              <label htmlFor="endpoint-role" className="mb-1.5 block text-xs font-semibold text-ink">What can my key call?</label>
              <select id="endpoint-role" value={role} onChange={event => setRole(event.target.value)} className={FIELD}>
                <option value="">Show every endpoint</option>
                {KEY_ROLES.map(value => <option key={value} value={value}>{ROLE_LABEL[value]} key</option>)}
              </select>
            </div>
            <Contents
              guide={guide}
              groups={groups.map(({ id, name, operations: { length } }) => ({ id, label: name, count: length }))}
              reading={[...(filtering ? [] : guide), ...groups].map(({ id }) => id)}
              onOpenGuide={openHidden}
              onOpenGroup={() => setMenu(false)}
            />
          </div>
        </div>
      </div>

      <main id="docs-main" tabIndex={-1} className={`mx-auto w-full min-w-0 max-w-6xl px-4 pb-24 outline-none sm:px-8 xl:px-12 ${ANCHOR}`}>
        {loading && !document && <p role="status" className="py-12 text-base text-secondary">Loading the documentation…</p>}
        {error && !document && <div className="py-12"><ReportError msg={error} status={errorStatus} onRetry={refetch} /></div>}
        {document && (
          <>
            <header className={filtering ? 'sr-only' : 'pb-12 pt-10 lg:pt-16'}>
              <h1 className="font-display text-display-lg tracking-tight text-ink">{document.info.title}</h1>
              <p className="mt-3 max-w-[52ch] text-lg leading-relaxed text-secondary">{document.info.summary}</p>
            </header>
            <p role="status" className={filtering ? 'pt-8 text-base text-secondary lg:pt-12' : 'sr-only'}>
              {!shown.length && 'No endpoint matches. '}{shown.length} of {operations.length} endpoints{role && ` for ${role === 'viewer' ? 'a' : 'an'} ${role} key`}
            </p>
            {filtering
              ? <button type="button" onClick={showAll} className={`mb-10 mt-1 text-sm ${LINK}`}>Show everything</button>
              : <Guide info={document.info} origin={origin} onOpen={openHidden} />}
            {groups.map(group => (
              <section key={group.id} id={group.id} className={`border-t border-border pb-6 pt-12 ${ANCHOR}`}>
                <h2 className="font-display text-headline-lg text-ink">{group.name}</h2>
                <p className={`mb-4 mt-2 ${PROSE}`}>{group.description}</p>
                {group.operations.map(op => <Endpoint key={op.operationId} op={op} origin={origin} open={op.operationId === target} />)}
              </section>
            ))}
          </>
        )}
      </main>
    </div>
  );
}
