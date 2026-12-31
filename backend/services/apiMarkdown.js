/**
 * The API documentation as Markdown, for AI agents and anything else that reads a page without running JavaScript. Made from
 * the same document as /docs, in three sizes: the overview (/llms.txt), one section (/docs/<section>.md) and everything (/docs.md).
 */
import { openApiDocument as api } from './apiCatalog.js';

const slugOf = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const operations = Object.entries(api.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ ...op, path, method: method.toUpperCase() })));
const sections = api.tags.map(tag => ({ ...tag, slug: slugOf(tag.name), operations: operations.filter(op => op.tags[0] === tag.name) }));
const forKeys = op => op['x-api-key'] || !op['x-role'];

const KEY_NEEDED = { viewer: 'any key', analyst: 'analyst or operator key', operator: 'operator key' };
const access = op => (!op['x-role'] ? 'no key needed' : op['x-api-key'] ? KEY_NEEDED[op['x-role']] : `${op['x-role'] === 'admin' ? 'administrator' : op['x-role']} sign-in only, API keys are refused`);

const guide = api.info['x-guide'].map(({ title, text, points = [] }) => [`## ${title}`, text, points.map(([term, meaning]) => `- **${term}**: ${meaning}`).join('\n')].filter(Boolean).join('\n\n')).join('\n\n');

const introduction = origin => `# ${api.info.title}

> ${api.info.summary}

${api.info.description}

Base address: ${origin}

\`\`\`bash
curl "${origin}/api/summary?startDate=2026-04-01&endDate=2026-04-30" -H "Authorization: Bearer $RECONCENTRAL_API_KEY"
\`\`\`

${guide}

## Which endpoint to use

${api.info['x-tasks'].map(task => `- ${task.goal}: \`${task.method} ${task.path}\``).join('\n')}`;

const parameterLine = ({ name, required, description, example, schema }) => `  - \`${name}\`${required ? ' (required)' : ''}: ${description}${schema?.enum ? ` One of: ${schema.enum.join(', ')}.` : ''}${example ? ` Example: ${example}` : ''}`;

function endpoint(op) {
  const [type, media] = Object.entries(op.requestBody?.content || {})[0] || [];
  const body = Object.entries(media?.schema.properties || {}).map(([name, { description }]) => ({ name, description, required: media.schema.required?.includes(name) }));
  const answer = op.responses[200];
  const lists = [
    ['Path', op.parameters.filter(parameter => parameter.in === 'path')],
    ['Query', op.parameters.filter(parameter => parameter.in === 'query')],
    [type === 'multipart/form-data' ? 'Form fields (multipart/form-data)' : 'JSON body', body],
  ];
  return [
    `### ${op.method} ${op.path}`,
    op.summary + (op.deprecated ? ` Deprecated: ${op.description}` : ''),
    [
      `- Access: ${access(op)}`,
      ...lists.filter(([, fields]) => fields.length).map(([title, fields]) => `- ${title}:\n${fields.map(parameterLine).join('\n')}`),
      `- Returns: ${answer.description}`,
    ].join('\n'),
    answer['x-fields'] && `\`\`\`text\n${answer['x-fields']}\n\`\`\``,
  ].filter(Boolean).join('\n\n');
}

const sectionText = section => `## ${section.name}\n\n${section.description}\n\n${section.operations.map(endpoint).join('\n\n')}`;

/** What the API is, how to call it, and one line for each endpoint a key can call. */
export function overviewMarkdown(origin) {
  const lists = sections.filter(section => section.operations.some(forKeys)).map(section => `### [${section.name}](${origin}/docs/${section.slug}.md)

${section.description}

${section.operations.filter(op => forKeys(op) && !op.deprecated).map(op => `- \`${op.method} ${op.path}\` (${access(op)}): ${op.summary}`).join('\n')}`);
  return `${introduction(origin)}

## Endpoints

Open a section for the parameters of each endpoint and the fields it returns. Deprecated endpoints are listed only there. Everything on one page: ${origin}/docs.md. OpenAPI 3.1: ${origin}/api/openapi.json.

${lists.join('\n\n')}
`;
}

/** Null when there is no such section. */
export function sectionMarkdown(origin, slug) {
  const section = sections.find(item => item.slug === slug);
  return section ? `# ${api.info.title}: ${section.name}\n\nHow to call the API, its limits and the other sections: ${origin}/llms.txt\n\n${sectionText(section)}\n` : null;
}

export function referenceMarkdown(origin) {
  return `${introduction(origin)}\n\n${sections.map(sectionText).join('\n\n')}\n`;
}
