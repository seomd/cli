import { jest } from '@jest/globals';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import fs from 'fs-extra';
import YAML from 'yaml';

let mockAxiosClient;
let mockAxiosGet;
let mockAxiosPost;

await jest.unstable_mockModule('axios', () => {
    mockAxiosGet = jest.fn();
    mockAxiosPost = jest.fn();
    mockAxiosClient = {
        get: mockAxiosGet,
        post: mockAxiosPost,
        interceptors: { response: { use: jest.fn() } },
    };

    return {
        default: {
            create: jest.fn(() => mockAxiosClient),
        },
    };
});

await jest.unstable_mockModule('ora', () => {
    return {
        default: () => {
            const spinner = {
                text: '',
                succeed: jest.fn(),
                fail: jest.fn(),
                start() {
                    return spinner;
                },
            };
            return spinner;
        },
    };
});

const { initCommand } = await import('../src/commands/init.js');
const { syncCommand } = await import('../src/commands/sync.js');
const { analyzeCommand, matchRoute, selectPages } = await import('../src/commands/analyze.js');
const { statusCommand } = await import('../src/commands/status.js');
const { validateCommand } = await import('../src/commands/validate.js');
const { generateCommand } = await import('../src/commands/generate.js');
const { checkCommand, auditRobotsTxt } = await import('../src/commands/check.js');
const { buildRobotsTxt } = await import('../src/commands/generate.js');
const { doctorCommand } = await import('../src/commands/doctor.js');
const { generateSeoMd } = await import('../src/generators/seomd.js');
const { parseSeoMd } = await import('../src/utils/parser.js');
const { writeAnalysisToSeoMd, writePageAnalysis, sanitizePageId } = await import('../src/utils/writeback.js');
const { resolveProvider } = await import('../src/providers/index.js');
const { MARKER_START } = await import('../src/utils/agent-wiring.js');
const { VALID_SITE_TYPES } = await import('../src/utils/constants.js');

async function makeTempDir() {
    return mkdtemp(path.join(os.tmpdir(), 'seomd-cli-test-'));
}

async function writeV2SeoMd(cwd, overrides = {}) {
    const content = generateSeoMd({
        site_type: 'saas',
        domain: 'example.com',
        brand: 'Example Brand',
        primary_keyword: 'example keyword',
        competitors: ['comp.example'],
        ...overrides,
    });
    await fs.writeFile(path.join(cwd, 'SEO.md'), content, 'utf8');
}

function makeApiResponse(overrides = {}) {
    return {
        provider: 'foxcite',
        domain: 'example.com',
        brand_name: 'Example Brand',
        credits_remaining: 5,
        aeo_analysis: {
            overall_citation_rate: 0.5,
            overall_gap_score: 42,
            engines_tracked: ['ChatGPT'],
            last_analyzed: '2026-01-01T00:00:00Z',
            next_analysis: '2026-01-08T00:00:00Z',
        },
        intent_analysis: {
            informational: {
                citation_rate: 0,
                top_cited_competitor: 'comp.example',
                gap_score: 0,
                trend: 'up',
            },
            comparison: {
                citation_rate: 0.1,
                top_cited_competitor: 'comp.example',
                gap_score: 15,
                trend: 'stable',
            },
        },
        page_analysis: [
            {
                id: 'homepage',
                url: '/',
                citation_rate: 0.3,
                gap_score: 20,
                top_cited_competitor: 'comp.example',
                gaps_for_brand: ['Add FAQ block'],
                markdown_content: '# homepage\n\ncontent\n',
            },
        ],
        ...overrides,
    };
}

function clearProviderEnv() {
    delete process.env.SEOMD_PROVIDER;
    delete process.env.SEOMD_API_URL;
    delete process.env.SEOMD_API_KEY;
    delete process.env.SEOMD_PAYMENT_TOKEN;
    delete process.env.SEOMD_DOMAIN;
}

describe('init (v2)', () => {
    let cwd;
    let prevCwd;
    let logSpy;

    beforeEach(async () => {
        cwd = await makeTempDir();
        prevCwd = process.cwd();
        process.chdir(cwd);
        process.exitCode = undefined;
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(async () => {
        logSpy.mockRestore();
        process.chdir(prevCwd);
        process.exitCode = undefined;
        await rm(cwd, { recursive: true, force: true });
    });

    test('-y scaffolds valid v2 SEO.md, .seo/ workspace, and wires AGENTS.md', async () => {
        await initCommand({ yes: true, type: 'saas' });

        expect(process.exitCode).toBe(0);
        expect(await fs.pathExists(path.join(cwd, 'SEO.md'))).toBe(true);
        expect(await fs.pathExists(path.join(cwd, '.seo', 'REVERSE.md'))).toBe(true);
        expect(await fs.pathExists(path.join(cwd, '.seo', 'README.md'))).toBe(true);

        // No empty placeholder page files created prematurely
        const pageFiles = await fs.readdir(path.join(cwd, '.seo', 'pages'));
        expect(pageFiles).toHaveLength(0);

        // AGENTS.md created and wired
        const agentsMd = await fs.readFile(path.join(cwd, 'AGENTS.md'), 'utf8');
        expect(agentsMd).toContain(MARKER_START);
        expect(agentsMd).toContain('SEO.md');

        // Generated SEO.md immediately passes validate
        await validateCommand({ json: true });
        expect(process.exitCode).toBe(0);
    });

    test('wires into existing CLAUDE.md idempotently without duplicating block', async () => {
        await fs.writeFile(path.join(cwd, 'CLAUDE.md'), '# CLAUDE.md\n\nExisting rules.\n', 'utf8');

        await initCommand({ yes: true, type: 'saas' });
        await initCommand({ yes: true, type: 'saas', force: true });

        const claudeMd = await fs.readFile(path.join(cwd, 'CLAUDE.md'), 'utf8');
        expect(claudeMd).toContain('Existing rules.');
        expect(claudeMd.split(MARKER_START)).toHaveLength(2);
        expect(await fs.pathExists(path.join(cwd, 'AGENTS.md'))).toBe(false);
    });

    test('skips a CLAUDE.md that only imports AGENTS.md (no duplicate block)', async () => {
        await fs.writeFile(path.join(cwd, 'AGENTS.md'), '# AGENTS.md\n\nRules.\n', 'utf8');
        await fs.writeFile(path.join(cwd, 'CLAUDE.md'), '@AGENTS.md\n', 'utf8');

        await initCommand({ yes: true, type: 'saas' });

        expect(await fs.readFile(path.join(cwd, 'AGENTS.md'), 'utf8')).toContain(MARKER_START);
        expect(await fs.readFile(path.join(cwd, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
    });

    test('respects --no-wire-agents', async () => {
        await initCommand({ yes: true, type: 'saas', wireAgents: false });
        expect(await fs.pathExists(path.join(cwd, 'AGENTS.md'))).toBe(false);
    });

    test('detects Next.js App Router routes and marks them live', async () => {
        await fs.writeJson(path.join(cwd, 'package.json'), {
            name: 'acme-web',
            dependencies: { next: '15.0.0' },
        });
        await fs.ensureDir(path.join(cwd, 'app', 'pricing'));
        await fs.ensureDir(path.join(cwd, 'app', '(marketing)', 'about'));
        await fs.writeFile(path.join(cwd, 'app', 'page.tsx'), 'export default function Home() {}', 'utf8');
        await fs.writeFile(path.join(cwd, 'app', 'pricing', 'page.tsx'), 'export default function Pricing() {}', 'utf8');
        await fs.writeFile(path.join(cwd, 'app', '(marketing)', 'about', 'page.tsx'), 'export default function About() {}', 'utf8');

        await initCommand({ yes: true, type: 'saas' });

        const { data } = await parseSeoMd(cwd);
        const homepage = data.pages.find((p) => p.url === '/');
        const pricing = data.pages.find((p) => p.url === '/pricing');
        const about = data.pages.find((p) => p.url === '/about');

        expect(homepage.status).toBe('live');
        expect(pricing.status).toBe('live');
        expect(about.status).toBe('live');
    });

    test('handles special YAML characters and normalizes domain with protocol', async () => {
        await initCommand({
            yes: true,
            brand: 'Acme: "AI" #1',
            domain: 'https://acme.com/',
            primaryKeyword: 'billing: automation "pro"',
        });

        const { format, data } = await parseSeoMd(cwd);
        expect(format).toBe('v2');
        expect(data.site.brand).toBe('Acme: "AI" #1');
        expect(data.site.domain).toBe('acme.com');
        expect(data.site.canonical).toBe('https://acme.com');
        expect(data.keywords.primary).toBe('billing: automation "pro"');
    });

    test('-y refuses to overwrite an existing v2 SEO.md without --force', async () => {
        await initCommand({ yes: true, type: 'saas', primaryKeyword: 'invoice software' });
        const before = await fs.readFile(path.join(cwd, 'SEO.md'), 'utf8');

        process.exitCode = undefined;
        await initCommand({ yes: true, type: 'saas', primaryKeyword: 'something else' });

        expect(process.exitCode).toBe(1);
        expect(await fs.readFile(path.join(cwd, 'SEO.md'), 'utf8')).toBe(before);
        expect(await fs.pathExists(path.join(cwd, 'SEO.md.bak'))).toBe(false);
    });

    test('--force backs up the existing SEO.md before regenerating', async () => {
        await initCommand({ yes: true, type: 'saas', primaryKeyword: 'invoice software' });
        const before = await fs.readFile(path.join(cwd, 'SEO.md'), 'utf8');

        await initCommand({ yes: true, type: 'saas', force: true, primaryKeyword: 'billing api' });

        expect(process.exitCode).toBe(0);
        expect(await fs.readFile(path.join(cwd, 'SEO.md.bak'), 'utf8')).toBe(before);
        const { data } = await parseSeoMd(cwd);
        expect(data.keywords.primary).toBe('billing api');
    });

    test('never overwrites existing .seo/REVERSE.md or .seo/README.md', async () => {
        await fs.ensureDir(path.join(cwd, '.seo'));
        await fs.writeFile(path.join(cwd, '.seo', 'REVERSE.md'), 'provider intelligence', 'utf8');
        await fs.writeFile(path.join(cwd, '.seo', 'README.md'), 'my notes', 'utf8');

        await initCommand({ yes: true, type: 'saas' });

        expect(process.exitCode).toBe(0);
        expect(await fs.readFile(path.join(cwd, '.seo', 'REVERSE.md'), 'utf8')).toBe('provider intelligence');
        expect(await fs.readFile(path.join(cwd, '.seo', 'README.md'), 'utf8')).toBe('my notes');
    });

    test('-y upgrades a v1 SEO.md to v2, carrying values over and keeping a backup', async () => {
        const v1 = [
            '# SEO.md',
            'site:',
            '  type: saas',
            '  domain: acme.com',
            '  canonical: <https://acme.com>',
            '  locale: en-GB',
            'identity:',
            '  brand: "Acme"',
            '  tagline: "Usage-based billing for APIs"',
            'keywords:',
            '  primary: "api billing platform"',
            '  secondary: ["metered billing"]',
            '  negative: ["free"]',
            'intent:',
            '  comparison:',
            '    priority: high',
            '    queries: ["stripe billing vs acme"]',
            '  _analysis:',
            '    source: foxcite',
            'pages:',
            '  site_type: saas',
            '  required:',
            '    - id: homepage',
            '      url: /',
            '      primary_keyword: "api billing platform"',
            '      status: live',
            '      priority: 1',
            '    - id: changelog',
            '      url: /changelog',
            '      primary_keyword: "acme changelog"',
            '      status: planned',
            '      priority: 2',
            'aeo:',
            '  competitors_to_monitor: ["stripe.com"]',
            'platform:',
            '  provider: foxcite',
            '',
        ].join('\n');
        await fs.writeFile(path.join(cwd, 'SEO.md'), v1, 'utf8');

        await initCommand({ yes: true });

        expect(process.exitCode).toBe(0);
        expect(await fs.readFile(path.join(cwd, 'SEO.md.bak'), 'utf8')).toBe(v1);

        const { format, data, body } = await parseSeoMd(cwd);
        expect(format).toBe('v2');
        expect(data.site.brand).toBe('Acme');
        expect(data.site.domain).toBe('acme.com');
        expect(data.site.canonical).toBe('https://acme.com');
        expect(data.site.locale).toBe('en-GB');
        expect(data.keywords.primary).toBe('api billing platform');
        expect(data.keywords.secondary).toEqual(['metered billing']);
        expect(data.keywords.negative).toEqual(['free']);
        expect(data.intent.comparison.queries).toEqual(['stripe billing vs acme']);
        expect(data.intent._analysis).toBeUndefined();
        expect(data.competitors).toEqual([{ domain: 'stripe.com' }]);
        expect(data.provider.name).toBe('foxcite');
        expect(data.pages.find((p) => p.url === '/changelog').keyword).toBe('acme changelog');
        expect(body).toContain('Usage-based billing for APIs');

        await validateCommand({ json: true });
        expect(process.exitCode).toBe(0);
    });

    test('scanRepo detects crawl files served by Next.js route handlers and Astro endpoints', async () => {
        const { scanRepo } = await import('../src/utils/repo-scanner.js');

        await fs.ensureDir(path.join(cwd, 'src', 'app', 'llms.txt'));
        await fs.writeFile(path.join(cwd, 'src', 'app', 'llms.txt', 'route.ts'), 'export async function GET() {}', 'utf8');
        await fs.writeFile(path.join(cwd, 'src', 'app', 'robots.ts'), 'export default function robots() {}', 'utf8');
        let info = await scanRepo(cwd);
        expect(info.hasLlmsTxt).toBe(true);
        expect(info.hasRobotsTxt).toBe(true);
        expect(info.hasSitemap).toBe(false);

        await fs.remove(path.join(cwd, 'src', 'app'));
        await fs.ensureDir(path.join(cwd, 'src', 'pages'));
        await fs.writeFile(path.join(cwd, 'src', 'pages', 'sitemap.xml.ts'), 'export const GET = () => {}', 'utf8');
        info = await scanRepo(cwd);
        expect(info.hasSitemap).toBe(true);
        expect(info.hasLlmsTxt).toBe(false);
    });

    test('rejects invalid --type', async () => {
        await initCommand({ yes: true, type: 'invalid-type' });
        expect(process.exitCode).toBe(1);
        expect(await fs.pathExists(path.join(cwd, 'SEO.md'))).toBe(false);
    });
});

describe('validate', () => {
    let cwd;
    let prevCwd;

    beforeEach(async () => {
        cwd = await makeTempDir();
        prevCwd = process.cwd();
        process.chdir(cwd);
        process.exitCode = undefined;
    });

    afterEach(async () => {
        process.chdir(prevCwd);
        process.exitCode = undefined;
        await rm(cwd, { recursive: true, force: true });
    });

    test.each(VALID_SITE_TYPES)('v2 template for site type %s passes validation', async (siteType) => {
        await writeV2SeoMd(cwd, { site_type: siteType });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        await validateCommand({ json: true });
        expect(process.exitCode).toBe(0);

        const parsed = JSON.parse(logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n'));
        expect(parsed.valid).toBe(true);
        expect(parsed.format).toBe('v2');
        expect(parsed.errors).toHaveLength(0);

        logSpy.mockRestore();
    });

    test('supports legacy v1 raw YAML SEO.md and fails when missing required sections', async () => {
        await fs.writeFile(
            path.join(cwd, 'SEO.md'),
            YAML.stringify({ site: { domain: 'example.com', type: 'saas' } }),
            'utf8'
        );
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        await validateCommand();
        expect(process.exitCode).toBe(1);

        logSpy.mockRestore();
    });

    test('check fails a page with a price that is not in claims.prices', async () => {
        await writeV2SeoMd(cwd);
        const raw = await fs.readFile(path.join(cwd, 'SEO.md'), 'utf8');
        await fs.writeFile(path.join(cwd, 'SEO.md'), raw.replace(/claims:\n  prices: \[\]\n  forbidden: \[\]/, 'claims:\n  prices: ["$0", "$99"]\n  forbidden: [unlimited]'), 'utf8');
        await fs.ensureDir(path.join(cwd, 'out'));
        await fs.writeFile(path.join(cwd, 'out', 'pricing.html'),
            '<html><head><title>Pricing</title></head><body><h1>Pricing</h1><p>Pro is $49 per month.</p><li>Unlimited seats</li></body></html>', 'utf8');
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await checkCommand('out', { json: true });
        const report = JSON.parse(logSpy.mock.calls.map((c) => c.join(' ')).join('\n'));
        logSpy.mockRestore();
        expect(process.exitCode).toBe(1);
        expect(report.errors.map((e) => e.rule)).toEqual(expect.arrayContaining(['claims-price', 'claims-forbidden']));
    });

    test('rejects an invalid crawl.ai_training value', async () => {
        await writeV2SeoMd(cwd);
        const raw = await fs.readFile(path.join(cwd, 'SEO.md'), 'utf8');
        await fs.writeFile(path.join(cwd, 'SEO.md'), raw.replace('ai_training: allow', 'ai_training: sometimes'), 'utf8');
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await validateCommand({ json: true });
        expect(process.exitCode).toBe(1);
        expect(logSpy.mock.calls.join('\n')).toContain('crawl.ai_training');
        logSpy.mockRestore();
    });

    test('--strict fails when warnings exist', async () => {
        await writeV2SeoMd(cwd); // keywords.secondary is empty -> warning
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        await validateCommand({ strict: true, json: true });
        expect(process.exitCode).toBe(1);

        logSpy.mockRestore();
    });
});

describe('generate & check & doctor (local zero-API-key loop)', () => {
    let cwd;
    let prevCwd;

    beforeEach(async () => {
        cwd = await makeTempDir();
        prevCwd = process.cwd();
        process.chdir(cwd);
        process.exitCode = undefined;
        clearProviderEnv();
    });

    afterEach(async () => {
        clearProviderEnv();
        process.chdir(prevCwd);
        process.exitCode = undefined;
        await rm(cwd, { recursive: true, force: true });
    });

    test('generate creates robots.txt, llms.txt, and JSON-LD schema', async () => {
        await writeV2SeoMd(cwd);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        await generateCommand('robots', { out: 'public/robots.txt' });
        await generateCommand('llms', { out: 'public/llms.txt' });
        await generateCommand('schema', { out: 'public/schema.json' });

        const robots = await fs.readFile(path.join(cwd, 'public', 'robots.txt'), 'utf8');
        expect(robots).toContain('User-agent: GPTBot');
        expect(robots).toContain('Sitemap: https://example.com/sitemap.xml');

        const llms = await fs.readFile(path.join(cwd, 'public', 'llms.txt'), 'utf8');
        expect(llms).toContain('# Example Brand');
        expect(llms).toContain('https://example.com');

        const schema = JSON.parse(await fs.readFile(path.join(cwd, 'public', 'schema.json'), 'utf8'));
        expect(schema['@context']).toBe('https://schema.org');
        expect(Array.isArray(schema['@graph'])).toBe(true);

        logSpy.mockRestore();
    });

    test('generate keeps init template text out of llms.txt and JSON-LD', async () => {
        await writeV2SeoMd(cwd);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        await generateCommand('llms', { out: 'public/llms.txt' });
        await generateCommand('schema', { out: 'public/schema.json' });

        const llms = await fs.readFile(path.join(cwd, 'public', 'llms.txt'), 'utf8');
        expect(llms).not.toMatch(/replace with/i);
        expect(llms).toContain('> Example Brand (example.com) — example keyword.');

        const schemaRaw = await fs.readFile(path.join(cwd, 'public', 'schema.json'), 'utf8');
        expect(schemaRaw).not.toMatch(/replace with/i);
        const schema = JSON.parse(schemaRaw);
        expect(schema['@graph'].some((n) => n['@type'] === 'FAQPage')).toBe(false);

        expect(errSpy.mock.calls.join('\n')).toContain('One-liner');
        expect(process.exitCode).toBe(0);

        logSpy.mockRestore();
        errSpy.mockRestore();
    });

    test('generate --strict refuses to write output while template text remains', async () => {
        await writeV2SeoMd(cwd);
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        await generateCommand('llms', { out: 'public/llms.txt', strict: true });

        expect(process.exitCode).toBe(1);
        expect(await fs.pathExists(path.join(cwd, 'public', 'llms.txt'))).toBe(false);
        errSpy.mockRestore();
    });

    test('generate uses the founder one-liner in llms.txt and the FAQ answer', async () => {
        await writeV2SeoMd(cwd, { carry: { tagline: 'Usage-based billing for APIs.' } });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        await generateCommand('llms', { out: 'public/llms.txt' });
        await generateCommand('schema', { out: 'public/schema.json' });

        const llms = await fs.readFile(path.join(cwd, 'public', 'llms.txt'), 'utf8');
        expect(llms).toContain('> Example Brand — Usage-based billing for APIs.');
        const schema = JSON.parse(await fs.readFile(path.join(cwd, 'public', 'schema.json'), 'utf8'));
        const faq = schema['@graph'].find((n) => n['@type'] === 'FAQPage');
        expect(faq.mainEntity[0].acceptedAnswer.text).toBe('Example Brand — Usage-based billing for APIs.');

        logSpy.mockRestore();
        errSpy.mockRestore();
    });

    test('validate warns when Canonical Product Facts still hold template text', async () => {
        await writeV2SeoMd(cwd);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        await validateCommand({ json: true });
        const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
        expect(process.exitCode).toBe(0);
        expect(output).toContain('template text');
        expect(output).toContain('Pricing / offer');

        logSpy.mockRestore();
    });

    test('check <page URL> audits only that page and reads crawl files from the origin', async () => {
        await writeV2SeoMd(cwd);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const html = '<html><head><title>Post title here</title>'
            + '<meta name="description" content="A description that is comfortably between fifty and one hundred sixty characters long.">'
            + '<script type="application/ld+json">{"@type":"BlogPosting"}</script></head><body><h1>Post</h1></body></html>';
        const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => ({
            ok: true,
            status: 200,
            text: async () => (String(url).endsWith('.txt') ? 'User-agent: *\nAllow: /\n' : html),
        }));

        await checkCommand('https://example.com/blog/some-post/?ref=x');

        const urls = fetchSpy.mock.calls.map((c) => String(c[0]));
        expect(urls).toContain('https://example.com/robots.txt');
        expect(urls).toContain('https://example.com/llms.txt');
        expect(urls).toContain('https://example.com/blog/some-post?ref=x');
        expect(urls.some((u) => u.includes('/blog/some-post/robots.txt'))).toBe(false);
        expect(urls.some((u) => u.endsWith('/pricing'))).toBe(false);

        fetchSpy.mockRestore();
        logSpy.mockRestore();
    });

    test('generate robots repeats site disallows in every AI bot group', () => {
        const robots = buildRobotsTxt({ site: { domain: 'example.com' }, crawl: { disallow: ['/admin'] } });
        const gptGroup = robots.split('\n\n').find((g) => g.includes('User-agent: GPTBot'));
        expect(gptGroup).toContain('Allow: /');
        expect(gptGroup).toContain('Disallow: /admin');
    });

    test('crawl.ai_training: block disallows training crawlers but keeps search crawlers', () => {
        const robots = buildRobotsTxt({ site: { domain: 'example.com' }, crawl: { ai_training: 'block', disallow: [] } });
        const group = (ua) => robots.split('\n\n').find((g) => g.split('\n').includes(`User-agent: ${ua}`));
        expect(group('GPTBot')).toContain('Disallow: /');
        expect(group('ClaudeBot')).toContain('Disallow: /');
        expect(group('Google-Extended')).toContain('Disallow: /');
        expect(group('OAI-SearchBot')).toContain('Allow: /');
        expect(group('Claude-SearchBot')).toContain('Allow: /');
        expect(group('PerplexityBot')).toContain('Allow: /');

        // The generated file passes its own audit
        expect(auditRobotsTxt(robots, true, 'block')).toEqual({ errors: [], warnings: [] });
    });

    test('robots audit: training blocks are errors only when SEO.md allows training', () => {
        const robots = 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n';
        expect(auditRobotsTxt(robots, true, 'allow').errors).toHaveLength(1);
        expect(auditRobotsTxt(robots, true, 'block').errors).toHaveLength(0);
        // block, but ClaudeBot etc. are not disallowed
        expect(auditRobotsTxt(robots, true, 'block').warnings.some((w) => w.message.includes('ClaudeBot'))).toBe(true);
        // blocking a search crawler is always an error
        const searchBlocked = 'User-agent: OAI-SearchBot\nDisallow: /\n';
        expect(auditRobotsTxt(searchBlocked, true, 'block').errors[0].message).toContain('search answers');
    });

    test('check audits local HTML directory and flags blocked AI bots + missing H1', async () => {
        await writeV2SeoMd(cwd);
        await fs.ensureDir(path.join(cwd, 'dist'));
        await fs.writeFile(
            path.join(cwd, 'dist', 'robots.txt'),
            'User-agent: GPTBot\nDisallow: /\n',
            'utf8'
        );
        await fs.writeFile(
            path.join(cwd, 'dist', 'index.html'),
            '<html><head><title>Home</title></head><body><p>No H1 here</p></body></html>',
            'utf8'
        );

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await checkCommand('dist', { json: true });

        expect(process.exitCode).toBe(1);
        const report = JSON.parse(logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n'));
        expect(report.passed).toBe(false);
        expect(report.errors.some((e) => e.rule === 'ai-bots')).toBe(true);
        expect(report.errors.some((e) => e.rule === 'h1')).toBe(true);

        logSpy.mockRestore();
    });

    test('doctor reports SEO.md, agent wiring, and local-only provider state', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await initCommand({ yes: true, type: 'saas' });
        logSpy.mockClear();

        await doctorCommand({ json: true });
        expect(process.exitCode).toBe(0);

        const report = JSON.parse(logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n'));
        expect(report.seomd.valid).toBe(true);
        expect(report.agents.wiredFiles).toContain('AGENTS.md');
        expect(report.provider.configured).toBe(false);

        logSpy.mockRestore();
    });
});

describe('providers (vendor-agnostic)', () => {
    afterEach(() => {
        clearProviderEnv();
    });

    test('returns null when unconfigured', () => {
        clearProviderEnv();
        expect(resolveProvider({})).toBeNull();
    });

    test('third-party provider without endpoint gives actionable capability error', async () => {
        process.env.SEOMD_PROVIDER = 'ahrefs';
        const provider = resolveProvider({});
        expect(provider.name).toBe('ahrefs');
        await expect(provider.analyze({})).rejects.toThrow(/Ahrefs.*PROVIDER_SPEC\.md/s);
    });

    test('custom provider with SEOMD_API_URL uses POST /cli/sync', async () => {
        process.env.SEOMD_PROVIDER = 'custom';
        process.env.SEOMD_API_URL = 'https://api.custom-seo.test';
        process.env.SEOMD_API_KEY = 'secret';

        mockAxiosPost.mockResolvedValueOnce({ data: makeApiResponse({ provider: 'custom' }) });

        const provider = resolveProvider({});
        const res = await provider.sync({ domain: 'example.com', pages: [{ id: 'homepage', url: '/' }] });
        expect(res.provider).toBe('custom');
        expect(mockAxiosPost).toHaveBeenCalledWith('/cli/sync', expect.objectContaining({ domain: 'example.com' }));
    });
});

describe('status', () => {
    let cwd;
    let prevCwd;

    beforeEach(async () => {
        cwd = await makeTempDir();
        prevCwd = process.cwd();
        process.chdir(cwd);
        process.exitCode = undefined;
    });

    afterEach(async () => {
        process.chdir(prevCwd);
        process.exitCode = undefined;
        await rm(cwd, { recursive: true, force: true });
    });

    test('returns no_data JSON when no analysis exists', async () => {
        await writeV2SeoMd(cwd);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        await statusCommand({ json: true });
        expect(process.exitCode).toBe(0);

        const parsed = JSON.parse(logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n'));
        expect(parsed.status).toBe('no_data');
        logSpy.mockRestore();
    });

    test('preserves 0 values in structured JSON output', async () => {
        await writeV2SeoMd(cwd);
        await writeAnalysisToSeoMd(null, makeApiResponse(), cwd, { provider: 'foxcite' });

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await statusCommand({ json: true });

        expect(process.exitCode).toBe(0);
        const parsed = JSON.parse(logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n'));
        expect(parsed.overall.gap_score).toBe(42);
        expect(parsed.overall.citation_rate).toBe(0.5);
        expect(parsed.intent.informational.citation_rate).toBe(0);
        expect(parsed.intent.informational.gap_score).toBe(0);

        logSpy.mockRestore();
    });
});

describe('analyze & sync & writeback', () => {
    let cwd;
    let prevCwd;
    let logSpy;

    beforeEach(async () => {
        cwd = await makeTempDir();
        prevCwd = process.cwd();
        process.chdir(cwd);
        process.exitCode = undefined;
        clearProviderEnv();
        process.env.SEOMD_PROVIDER = 'foxcite';
        process.env.SEOMD_API_KEY = 'test-key';
        await writeV2SeoMd(cwd);
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(async () => {
        logSpy.mockRestore();
        clearProviderEnv();
        process.chdir(prevCwd);
        process.exitCode = undefined;
        await rm(cwd, { recursive: true, force: true });
    });

    test('analyze --intent filters queries to requested category', async () => {
        mockAxiosPost.mockResolvedValueOnce({ data: makeApiResponse() });

        await analyzeCommand({ intent: 'comparison' });

        expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        const [, payload] = mockAxiosPost.mock.calls[0];
        expect(Object.keys(payload.queries)).toEqual(['comparison']);
    });

    test('partial analyze --page merges into existing STATUS.yml instead of overwriting', async () => {
        // First run: homepage
        mockAxiosPost.mockResolvedValueOnce({ data: makeApiResponse() });
        await analyzeCommand({ page: '/' });

        // Second run: pricing only
        mockAxiosPost.mockResolvedValueOnce({
            data: makeApiResponse({
                page_analysis: [
                    {
                        id: 'pricing',
                        url: '/pricing',
                        citation_rate: 0.25,
                        gap_score: 55,
                        top_cited_competitor: 'comp.example',
                        markdown_content: '# pricing\n',
                    },
                ],
            }),
        });
        await analyzeCommand({ page: '/pricing', engines: 'Claude' });

        const status = YAML.parse(await fs.readFile(path.join(cwd, '.seo', 'STATUS.yml'), 'utf8'));
        const ids = status.pages.pages.map((p) => p.id);
        expect(ids).toContain('homepage');
        expect(ids).toContain('pricing');
    });

    test('matchRoute enforces required dynamic segments', () => {
        expect(matchRoute('/vs/[competitor]', '/vs/asana')).toBe(true);
        expect(matchRoute('/vs/[competitor]', '/vs')).toBe(false);
        expect(matchRoute('/pricing', '/pricing/')).toBe(true);
    });

    test('selectPages prefers an exact route over a wildcard route', () => {
        const pages = [
            { id: 'blog-post', url: '/blog/best-trackers' },
            { id: 'blog-slug', url: '/blog/[slug]' },
        ];
        expect(selectPages(pages, '/blog/best-trackers/').map((p) => p.id)).toEqual(['blog-post']);
        expect(selectPages(pages, '/blog/other-post').map((p) => p.id)).toEqual(['blog-slug']);
        expect(selectPages(pages, '/nope')).toEqual([]);
    });

    test('writePageAnalysis sanitizes page.id against path traversal', async () => {
        expect(sanitizePageId('../../etc/passwd')).toBe('etc-passwd');
        await writePageAnalysis(cwd, {
            page_analysis: [{ id: '../../escape', markdown_content: '# safe' }],
        });
        expect(await fs.pathExists(path.join(cwd, '.seo', 'pages', 'escape.md'))).toBe(true);
        expect(await fs.pathExists(path.join(cwd, 'escape.md'))).toBe(false);
    });

    test('sync writes analysis and dryRun does not modify files', async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: makeApiResponse() });
        await syncCommand({ dryRun: true });
        expect(await fs.pathExists(path.join(cwd, '.seo', 'STATUS.yml'))).toBe(false);

        mockAxiosGet.mockResolvedValueOnce({ data: makeApiResponse() });
        await syncCommand({ dryRun: false });
        const statusYaml = await fs.readFile(path.join(cwd, '.seo', 'STATUS.yml'), 'utf8');
        expect(statusYaml).toContain('overall_gap_score: 42');
        expect(statusYaml).toContain('source: foxcite');
    });

    test('validate fails when SEO.md frontmatter contains a YAML comment', async () => {
        const current = await fs.readFile(path.join(cwd, 'SEO.md'), 'utf8');
        const withComment = current.replace(
            'claims:',
            '# Internal note that should never leak\nclaims:'
        );
        await fs.writeFile(path.join(cwd, 'SEO.md'), withComment, 'utf8');

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await validateCommand({ json: true });
        const output = JSON.parse(logSpy.mock.calls[0][0]);
        logSpy.mockRestore();

        expect(output.valid).toBe(false);
        expect(process.exitCode).toBe(1);
        expect(output.errors.some((e) => e.path === 'frontmatter' && /YAML comments/i.test(e.message))).toBe(true);
    });

    test('validate fails when SEO.md body contains an HTML comment', async () => {
        const current = await fs.readFile(path.join(cwd, 'SEO.md'), 'utf8');
        await fs.writeFile(path.join(cwd, 'SEO.md'), `${current}\n<!-- internal todo -->\n`, 'utf8');

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await validateCommand({ json: true });
        const output = JSON.parse(logSpy.mock.calls[0][0]);
        logSpy.mockRestore();

        expect(output.valid).toBe(false);
        expect(process.exitCode).toBe(1);
        expect(output.errors.some((e) => e.path === 'body' && /HTML comments/i.test(e.message))).toBe(true);
    });

    test('validate allows # inside quoted YAML strings and Markdown headings', async () => {
        const current = await fs.readFile(path.join(cwd, 'SEO.md'), 'utf8');
        const withHashString = current.replace(
            'brand: Example Brand',
            'brand: "#1 Example Brand"'
        );
        await fs.writeFile(path.join(cwd, 'SEO.md'), withHashString, 'utf8');

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await validateCommand({ json: true });
        const output = JSON.parse(logSpy.mock.calls[0][0]);
        logSpy.mockRestore();

        expect(output.valid).toBe(true);
        expect(process.exitCode).toBe(0);
    });
});
