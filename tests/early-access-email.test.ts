import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, Next } from 'koa';
import type {} from '../types/generated/contentTypes';
import {
  loadEarlyAccessTemplate,
  renderEarlyAccessTemplate,
  mailchimpService,
} from '../src/services/mailchimp';
import earlyAccessControllerFactory from '../src/api/early-access/controllers/early-access';
import earlyAccessRoutes from '../src/api/early-access/routes/early-access';
import earlyAccessSchema from '../src/api/early-access/content-types/early-access/schema.json';

const TEMPLATE_PATH = path.resolve(
  process.cwd(),
  'email-templates',
  'early-access.html'
);

const OFFICIAL_SOCIAL_URLS = [
  'https://www.youtube.com/@DigiPowerX',
  'https://www.instagram.com/digipowerx/',
  'https://www.facebook.com/DigiPowerX/',
  'https://www.linkedin.com/company/digi-power-x/',
  'https://x.com/DigipowerX',
];

const noopNext: Next = async () => {};

interface SentResponse {
  data?: Record<string, unknown>;
  message?: string;
}

interface EarlyAccessHarness {
  mockStrapi: any;
  rows: Array<{ id: number; email: string }>;
  sendCalls: string[];
  sent: SentResponse[];
  badRequests: string[];
  serverErrors: string[];
}

/**
 * Builds a mock Strapi plus a stubbed Mailchimp send, so the controller can be
 * exercised end to end without touching a database or an email provider.
 */
function createHarness(options?: {
  existingEmails?: string[];
  sendResult?: boolean | (() => Promise<boolean>);
}): EarlyAccessHarness {
  const rows: Array<{ id: number; email: string }> = (
    options?.existingEmails ?? []
  ).map((email, index) => ({ id: index + 1, email }));
  const sendCalls: string[] = [];
  const sent: SentResponse[] = [];
  const badRequests: string[] = [];
  const serverErrors: string[] = [];

  let nextId = rows.length + 1;

  const mockStrapi = {
    // `createCoreController` resolves the content type when the controller is built.
    contentType(uid: string) {
      assert.equal(uid, 'api::early-access.early-access');
      return {
        uid,
        ...earlyAccessSchema,
        attributes: earlyAccessSchema.attributes,
      };
    },
    db: {
      query: () => ({
        findOne: async ({ where }: { where: { email: string } }) =>
          rows.find((row) => row.email === where.email) ?? null,
      }),
    },
    entityService: {
      create: async (_uid: string, { data }: { data: { email: string } }) => {
        if (rows.some((row) => row.email === data.email)) {
          // Mirrors the unique constraint on the `email` attribute.
          throw new Error('UNIQUE constraint failed: early_accesses.email');
        }
        const row = { id: nextId, email: data.email };
        nextId += 1;
        rows.push(row);
        return row;
      },
    },
  };

  return { mockStrapi, rows, sendCalls, sent, badRequests, serverErrors };
}

function createCtx(
  body: unknown,
  harness: EarlyAccessHarness
): Context {
  return {
    request: { body },
    send: (payload: SentResponse) => {
      harness.sent.push(payload);
    },
    badRequest: (message: string) => {
      harness.badRequests.push(message);
      return undefined;
    },
    internalServerError: (message: string) => {
      harness.serverErrors.push(message);
      return undefined;
    },
  } as unknown as Context;
}

/** Runs the controller with the Mailchimp send stubbed out. */
async function subscribeThroughApi(
  harness: EarlyAccessHarness,
  body: unknown,
  sendImpl?: () => Promise<boolean>
): Promise<void> {
  const controller = earlyAccessControllerFactory({
    strapi: harness.mockStrapi,
  } as any) as { subscribe: (ctx: Context, next: Next) => unknown };

  const original = mailchimpService.sendEarlyAccessEmail;
  (mailchimpService as any).sendEarlyAccessEmail = async (email: string) => {
    harness.sendCalls.push(email);
    if (sendImpl) {
      return sendImpl();
    }
    return true;
  };

  try {
    await controller.subscribe(createCtx(body, harness), noopNext);
  } finally {
    (mailchimpService as any).sendEarlyAccessEmail = original;
  }
}

// ---------------------------------------------------------------------------
// Template integration
// ---------------------------------------------------------------------------

test('1. The approved template is installed at email-templates/early-access.html', () => {
  assert.equal(
    fs.existsSync(TEMPLATE_PATH),
    true,
    'email-templates/early-access.html must exist'
  );
  assert.equal(path.basename(TEMPLATE_PATH), 'early-access.html');

  const stats = fs.statSync(TEMPLATE_PATH);
  assert.equal(stats.isFile(), true);
  assert.ok(stats.size > 10000, 'template should be the full approved document');
});

test('2. The template loader resolves the file independently of process.cwd()', () => {
  const viaLoader = loadEarlyAccessTemplate();
  const viaDisk = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  assert.equal(viaLoader, viaDisk);

  const viaExplicitPath = loadEarlyAccessTemplate(TEMPLATE_PATH);
  assert.equal(viaExplicitPath, viaDisk);
});

test('3. The loader throws a clear error for a missing explicit template path', () => {
  assert.throws(
    () => loadEarlyAccessTemplate(path.join(process.cwd(), 'does-not-exist.html')),
    /Early Access email template not found at:/
  );
});

test('4. The recipient address is substituted into every {{email}} placeholder', () => {
  const template = loadEarlyAccessTemplate();
  const placeholderCount = (template.match(/\{\{email\}\}/g) || []).length;
  assert.equal(placeholderCount, 3, 'template should carry three {{email}} slots');

  const html = renderEarlyAccessTemplate(template, 'signup@example.com');
  const renderedCount = (html.match(/signup@example\.com/g) || []).length;
  assert.equal(renderedCount, 3);
  assert.doesNotMatch(html, /\{\{email\}\}/);
});

test('5. The rendered HTML contains no unresolved placeholders', () => {
  const html = renderEarlyAccessTemplate(
    loadEarlyAccessTemplate(),
    'signup@example.com'
  );
  assert.doesNotMatch(
    html,
    /\{\{[^}]+\}\}/,
    'every {{placeholder}} must be resolved before the HTML is uploaded'
  );
});

test('6. The recipient address is HTML-escaped', () => {
  const html = renderEarlyAccessTemplate(
    loadEarlyAccessTemplate(),
    '"><script>alert(1)</script>@example.com'
  );
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('7. An unknown placeholder is rejected rather than silently shipped', () => {
  assert.throws(
    () =>
      renderEarlyAccessTemplate(
        '<p>{{not_a_real_token}}</p>',
        'signup@example.com'
      ),
    /Unresolved Early Access template placeholder: \{\{not_a_real_token\}\}/
  );
});

test('8. Mailchimp compliance merge tags are injected for the footer and unsubscribe', () => {
  const html = renderEarlyAccessTemplate(
    loadEarlyAccessTemplate(),
    'signup@example.com'
  );
  assert.match(html, /\*\|UNSUB\|\*/, 'an unsubscribe merge tag is required');
  assert.match(html, /\*\|LIST:COMPANY\|\*/);
  assert.match(html, /\*\|LIST:ADDRESS\|\*/);
  assert.match(html, />Unsubscribe</);
});

test('9. The approved design is preserved', () => {
  const html = renderEarlyAccessTemplate(
    loadEarlyAccessTemplate(),
    'signup@example.com'
  );

  assert.match(html, /<title>Welcome to DigiPowerX Early Access<\/title>/);
  assert.match(html, /You're on the early access list/);
  assert.match(html, /Thanks for signing up for early access to/);
  assert.match(html, /Visit\s+DigiPowerX/);
  assert.match(html, /hero-server-room/, 'hero illustration must be retained');
  assert.match(html, /icon-check_vnrl7z\.png/);
  assert.match(html, /brightness\(0\) invert\(1\)/, 'logo treatment retained');
  assert.match(html, /max-width:600px/);
  assert.match(html, /@media only screen and \(max-width:599px\)/);
});

test('10. Every image source is an absolute HTTPS URL', () => {
  const html = renderEarlyAccessTemplate(
    loadEarlyAccessTemplate(),
    'signup@example.com'
  );
  const sources = [...html.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(sources.length >= 7, 'template should reference its images');
  for (const src of sources) {
    assert.match(src, /^https:\/\//, `image src must be absolute HTTPS: ${src}`);
  }
});

test('11. The five official social URLs are present exactly once each', () => {
  const html = renderEarlyAccessTemplate(
    loadEarlyAccessTemplate(),
    'signup@example.com'
  );
  for (const url of OFFICIAL_SOCIAL_URLS) {
    const occurrences = html.split(url).length - 1;
    assert.equal(occurrences, 1, `${url} should appear exactly once`);
  }
  assert.doesNotMatch(html, /https:\/\/www\.youtube\.com\/@DigipowerX/);
});

test('12. The service builds its HTML from the template file, not an inline literal', () => {
  const html = (mailchimpService as any).generateEarlyAccessEmailContent(
    'signup@example.com'
  );
  assert.equal(
    html,
    renderEarlyAccessTemplate(loadEarlyAccessTemplate(), 'signup@example.com')
  );

  const serviceSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'services', 'mailchimp.ts'),
    'utf8'
  );
  assert.doesNotMatch(
    serviceSource,
    /You're In!/,
    'the old hardcoded welcome HTML must be gone'
  );
  assert.match(serviceSource, /email-templates/);
});

test('13. The build copies email-templates into dist so the template ships', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  );
  assert.match(pkg.scripts.build, /email-templates/);
  assert.match(pkg.scripts.build, /dist\/email-templates/);
});

// ---------------------------------------------------------------------------
// Route and schema
// ---------------------------------------------------------------------------

test('14. The public route is POST /early-access handled by subscribe', () => {
  assert.equal(earlyAccessRoutes.routes.length, 1);
  const [route] = earlyAccessRoutes.routes;
  assert.equal(route.method, 'POST');
  assert.equal(route.path, '/early-access');
  assert.equal(route.handler, 'early-access.subscribe');
  assert.equal(route.config.auth, false);
});

test('15. The schema keeps email unique, which backs duplicate protection', () => {
  assert.equal(earlyAccessSchema.attributes.email.type, 'email');
  assert.equal(earlyAccessSchema.attributes.email.required, true);
  assert.equal(earlyAccessSchema.attributes.email.unique, true);
});

// ---------------------------------------------------------------------------
// Controller behaviour (email sending is mocked throughout)
// ---------------------------------------------------------------------------

test('16. A first-time signup is saved and triggers exactly one welcome email', async () => {
  const harness = createHarness();
  await subscribeThroughApi(harness, { data: { email: 'NewUser@Example.com' } });

  assert.deepEqual(harness.sendCalls, ['newuser@example.com']);
  assert.equal(harness.rows.length, 1);
  assert.equal(harness.rows[0].email, 'newuser@example.com');

  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0].message, 'Early access email sent');
  assert.equal(harness.sent[0].data?.emailSent, true);
  assert.equal(harness.sent[0].data?.alreadySubscribed, false);
});

test('17. Re-submitting a known address does NOT send a duplicate welcome email', async () => {
  const harness = createHarness({ existingEmails: ['known@example.com'] });
  await subscribeThroughApi(harness, { data: { email: 'known@example.com' } });

  assert.deepEqual(
    harness.sendCalls,
    [],
    'no welcome email may be sent for an address already on the list'
  );
  assert.equal(harness.rows.length, 1, 'no duplicate row is created');
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0].data?.alreadySubscribed, true);
  assert.equal(harness.sent[0].data?.emailSent, false);
  assert.equal(
    harness.sent[0].message,
    'This email is already on the early access list'
  );
});

test('18. Ten repeat submissions still produce exactly one welcome email', async () => {
  const harness = createHarness();
  for (let i = 0; i < 10; i += 1) {
    await subscribeThroughApi(harness, { data: { email: 'repeat@example.com' } });
  }

  assert.equal(harness.sendCalls.length, 1, 'exactly one email across 10 submits');
  assert.equal(harness.rows.length, 1);
  assert.equal(harness.sent.length, 10);
});

test('19. A Mailchimp failure still saves the record and does not fail the request', async () => {
  const harness = createHarness();
  await subscribeThroughApi(
    harness,
    { data: { email: 'fails@example.com' } },
    async () => {
      throw new Error('Mailchimp is unavailable');
    }
  );

  assert.equal(harness.rows.length, 1, 'the signup is still persisted');
  assert.equal(harness.serverErrors.length, 0, 'the request must not 500');
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0].data?.emailSent, false);
  assert.equal(
    harness.sent[0].message,
    'Signed up for early access; the welcome email could not be sent'
  );
});

test('20. A send that is skipped (provider unconfigured) is reported honestly', async () => {
  const harness = createHarness();
  await subscribeThroughApi(
    harness,
    { data: { email: 'skipped@example.com' } },
    async () => false
  );

  assert.equal(harness.sent[0].data?.emailSent, false);
  assert.equal(
    harness.sent[0].message,
    'Signed up for early access; the welcome email could not be sent'
  );
});

test('21. Invalid and missing addresses are rejected before any email is attempted', async () => {
  for (const body of [
    {},
    { data: {} },
    { data: { email: '' } },
    { data: { email: 'not-an-email' } },
    { data: { email: 'missing@domain' } },
    { data: { email: 'spaced out@example.com' } },
  ]) {
    const harness = createHarness();
    await subscribeThroughApi(harness, body);
    assert.equal(
      harness.badRequests.length,
      1,
      `expected rejection for ${JSON.stringify(body)}`
    );
    assert.equal(harness.sendCalls.length, 0);
    assert.equal(harness.rows.length, 0);
  }
});

test('22. A bare (non-data-wrapped) body is still accepted', async () => {
  const harness = createHarness();
  await subscribeThroughApi(harness, { email: 'bare@example.com' });

  assert.deepEqual(harness.sendCalls, ['bare@example.com']);
  assert.equal(harness.rows.length, 1);
});

test('23. sendEarlyAccessEmail returns false instead of throwing when unconfigured', async () => {
  const service = mailchimpService as any;
  const wasConfigured = service.isConfigured;
  service.isConfigured = false;
  try {
    const result = await mailchimpService.sendEarlyAccessEmail('nobody@example.com');
    assert.equal(result, false);
  } finally {
    service.isConfigured = wasConfigured;
  }
});
