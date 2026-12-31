import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import mailchimp from '@mailchimp/mailchimp_marketing';
import {
  ALERT_CATEGORIES,
  CATEGORY_TO_MAILCHIMP_TAG,
  EMAIL_ALERT_CONFIRMATION_SUBJECT,
  EmailAlertConfirmationService,
  applyAlertConditionals,
  escapeHtml,
  loadEmailAlertsTemplate,
  normalizeCategories,
  renderEmailAlertsConfirmation,
  resolveEmailAlertsTemplatePath,
  selectedCategoriesFromRecord,
  subscriberHash,
  validateTemplateUrl,
  type AlertCategory,
} from '../src/api/email-alert/services/email-alert-confirmation';
import emailAlertSchema from '../src/api/email-alert/content-types/email-alert/schema.json';

const TEMPLATE_PATH = path.resolve(
  process.cwd(),
  'email-templates',
  'email-alerts-unified-confirmation.html'
);

// Section fingerprints, taken from the three original source templates.
const SECTION_MARKERS: Record<AlertCategory, string> = {
  press_releases: 'icon-press_im1aqe',
  sec_filings: 'icon-sec_cr3vmk',
  stock_information: 'icon-stock_swktyd',
};

const ALL: AlertCategory[] = [...ALERT_CATEGORIES];

// ---------------------------------------------------------------------------
// Mailchimp test double
// ---------------------------------------------------------------------------

interface MailchimpStub {
  created: any[];
  content: any[];
  sent: string[];
  restore: () => void;
}

function stubMailchimp(options?: {
  memberStatus?: string | null;
  failOn?: 'create' | 'setContent' | 'send' | 'getMember';
}): MailchimpStub {
  const api = mailchimp as any;
  const original = {
    create: api.campaigns.create,
    setContent: api.campaigns.setContent,
    send: api.campaigns.send,
    getListMember: api.lists.getListMember,
  };

  const created: any[] = [];
  const content: any[] = [];
  const sent: string[] = [];
  let counter = 0;

  api.lists.getListMember = async () => {
    if (options?.failOn === 'getMember') {
      throw new Error('mailchimp lists failure');
    }
    if (options?.memberStatus === null || options?.memberStatus === undefined) {
      const err: any = new Error('Resource Not Found');
      err.status = 404;
      throw err;
    }
    return { status: options.memberStatus };
  };
  api.campaigns.create = async (body: any) => {
    if (options?.failOn === 'create') {
      throw new Error('mailchimp campaign create failure');
    }
    counter += 1;
    const campaign = { id: `camp_${counter}` };
    created.push({ ...campaign, body });
    return campaign;
  };
  api.campaigns.setContent = async (id: string, body: any) => {
    if (options?.failOn === 'setContent') {
      throw new Error('mailchimp setContent failure');
    }
    content.push({ id, html: body.html });
    return {};
  };
  api.campaigns.send = async (id: string) => {
    if (options?.failOn === 'send') {
      throw new Error('mailchimp send failure');
    }
    sent.push(id);
    return {};
  };

  return {
    created,
    content,
    sent,
    restore() {
      api.campaigns.create = original.create;
      api.campaigns.setContent = original.setContent;
      api.campaigns.send = original.send;
      api.lists.getListMember = original.getListMember;
    },
  };
}

/** Mock Strapi whose core store is backed by a plain Map. */
function createMockStrapi(options?: { disableStore?: boolean; backing?: Map<string, unknown> }) {
  const backing = options?.backing ?? new Map<string, unknown>();
  if (options?.disableStore) {
    return { backing, log: undefined } as any;
  }
  return {
    backing,
    store({ type, name }: { type: string; name: string }) {
      assert.equal(type, 'core');
      assert.equal(name, 'email-alert-confirmations');
      return {
        async get({ key }: { key: string }) {
          return backing.has(key) ? backing.get(key) : null;
        },
        async set({ key, value }: { key: string; value: unknown }) {
          backing.set(key, value);
        },
      };
    },
  } as any;
}

const ENV_KEYS = [
  'MAILCHIMP_API_KEY',
  'MAILCHIMP_SERVER_PREFIX',
  'MAILCHIMP_LIST_ID',
  'MAILCHIMP_FROM_NAME',
  'MAILCHIMP_REPLY_TO',
] as const;

function withTestEnv<T>(fn: () => T, overrides?: Record<string, string | undefined>): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.MAILCHIMP_API_KEY = 'test-key';
  process.env.MAILCHIMP_SERVER_PREFIX = 'us1';
  process.env.MAILCHIMP_LIST_ID = 'test-list';
  process.env.MAILCHIMP_FROM_NAME = 'DigiPowerX';
  process.env.MAILCHIMP_REPLY_TO = 'ir@digipowerx.com';
  for (const [k, v] of Object.entries(overrides ?? {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    for (const k of Object.keys(overrides ?? {})) {
      if (!(ENV_KEYS as readonly string[]).includes(k)) delete process.env[k];
    }
  }
}

async function sendWith(options: {
  selected: readonly AlertCategory[];
  email?: string;
  strapi?: any;
  stub?: MailchimpStub;
  memberStatus?: string | null;
  failOn?: 'create' | 'setContent' | 'send' | 'getMember';
}) {
  const stub = options.stub ?? stubMailchimp({
    memberStatus: options.memberStatus ?? 'subscribed',
    failOn: options.failOn,
  });
  const strapi = options.strapi ?? createMockStrapi();
  const service = new EmailAlertConfirmationService();
  try {
    const result = await withTestEnv(() =>
      service.sendConfirmation({
        strapi,
        email: options.email ?? 'investor@example.com',
        selected: options.selected,
      })
    );
    return { result, stub, strapi };
  } finally {
    if (!options.stub) stub.restore();
  }
}

// ---------------------------------------------------------------------------
// 1. Template installation and resolution
// ---------------------------------------------------------------------------

test('1. The unified template is installed in the backend templates directory', () => {
  assert.equal(fs.existsSync(TEMPLATE_PATH), true);
  assert.equal(
    path.basename(TEMPLATE_PATH),
    'email-alerts-unified-confirmation.html'
  );
  assert.ok(fs.statSync(TEMPLATE_PATH).size > 20000);
});

test('2. The template resolves without any machine-specific absolute path', () => {
  const resolved = resolveEmailAlertsTemplatePath();
  assert.equal(fs.existsSync(resolved), true);
  assert.equal(loadEmailAlertsTemplate(), fs.readFileSync(TEMPLATE_PATH, 'utf8'));

  const serviceSource = fs.readFileSync(
    path.resolve(
      process.cwd(),
      'src/api/email-alert/services/email-alert-confirmation.ts'
    ),
    'utf8'
  );
  assert.doesNotMatch(serviceSource, /C:\\\\Users/i);
  assert.doesNotMatch(serviceSource, /\/c\/Users/i);
});

test('3. The build copies email-templates into dist so the template ships', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  );
  assert.match(pkg.scripts.build, /email-templates/);
  assert.match(pkg.scripts.build, /dist\/email-templates/);
});

test('4. The three original source templates were not copied or modified', () => {
  // Only the unified template belongs in the backend.
  for (const name of [
    '02-press-releases.html',
    '03-sec-filings.html',
    '04-stock-information.html',
  ]) {
    assert.equal(
      fs.existsSync(path.resolve(process.cwd(), 'email-templates', name)),
      false,
      `${name} must not be copied into the backend`
    );
  }
});

// ---------------------------------------------------------------------------
// 2. All seven preference combinations
// ---------------------------------------------------------------------------

const COMBINATIONS: Array<{ label: string; selected: AlertCategory[] }> = [
  { label: 'Press Release', selected: ['press_releases'] },
  { label: 'SEC Filing', selected: ['sec_filings'] },
  { label: 'Stock Detail', selected: ['stock_information'] },
  { label: 'Press Release + SEC Filing', selected: ['press_releases', 'sec_filings'] },
  { label: 'Press Release + Stock Detail', selected: ['press_releases', 'stock_information'] },
  { label: 'SEC Filing + Stock Detail', selected: ['sec_filings', 'stock_information'] },
  { label: 'All three', selected: ALL },
];

test('5. All seven combinations render only the selected sections, once each', () => {
  const template = loadEmailAlertsTemplate();

  for (const { label, selected } of COMBINATIONS) {
    const html = renderEmailAlertsConfirmation(template, {
      email: 'investor@example.com',
      selected,
    });

    for (const category of ALERT_CATEGORIES) {
      const shouldShow = selected.includes(category);
      const occurrences = html.split(SECTION_MARKERS[category]).length - 1;
      assert.equal(
        occurrences,
        shouldShow ? 1 : 0,
        `${label}: ${category} should be ${shouldShow ? 'shown once' : 'hidden'}`
      );
    }

    // Exactly one header, one introduction, one footer — never a duplicated email.
    assert.equal(
      html.split('Digi%20new%20color%20logo').length - 1,
      1,
      `${label}: exactly one header`
    );
    assert.equal(
      html.split('Subscription confirmed</td>').length - 1,
      1,
      `${label}: exactly one confirmation introduction`
    );
    assert.equal(
      html.split('Manage preferences</a>').length - 1,
      1,
      `${label}: exactly one footer`
    );
    assert.equal(
      html.split('Unsubscribe</a>').length - 1,
      1,
      `${label}: exactly one unsubscribe link`
    );

    // No unresolved variables and no raw conditional syntax ever reaches a subscriber.
    assert.doesNotMatch(html, /\{\{[^}]+\}\}/, `${label}: no unresolved placeholders`);
    assert.doesNotMatch(html, /\{\{#if|\{\{\/if|\{%|<%/, `${label}: no raw conditionals`);

    assert.match(html, /investor@example\.com/, `${label}: recipient rendered`);
  }
});

test('6. Each combination sends exactly ONE email with ONE send operation', async () => {
  for (const { label, selected } of COMBINATIONS) {
    const { result, stub } = await sendWith({ selected });
    try {
      assert.equal(result.outcome, 'sent', label);
      assert.equal(stub.created.length, 1, `${label}: one campaign created`);
      assert.equal(stub.content.length, 1, `${label}: one content upload`);
      assert.equal(stub.sent.length, 1, `${label}: exactly one send operation`);
      assert.equal(
        stub.created[0].body.settings.subject_line,
        EMAIL_ALERT_CONFIRMATION_SUBJECT
      );
      // Targeted at exactly the one subscriber, never the whole audience.
      assert.equal(
        stub.created[0].body.recipients.segment_opts.conditions[0].value,
        'investor@example.com'
      );
    } finally {
      stub.restore();
    }
  }
});

test('7. A multi-category selection is one email, not one per category', async () => {
  const { result, stub } = await sendWith({ selected: ALL });
  try {
    assert.equal(result.outcome, 'sent');
    assert.equal(stub.sent.length, 1, 'three categories must not mean three emails');
    const html = stub.content[0].html;
    for (const category of ALERT_CATEGORIES) {
      assert.equal(html.split(SECTION_MARKERS[category]).length - 1, 1);
    }
  } finally {
    stub.restore();
  }
});

// ---------------------------------------------------------------------------
// 3. Validation and mapping
// ---------------------------------------------------------------------------

test('8. Empty preferences send nothing', async () => {
  const { result, stub } = await sendWith({ selected: [] });
  try {
    assert.equal(result.outcome, 'skipped_no_categories');
    assert.equal(stub.sent.length, 0);
  } finally {
    stub.restore();
  }
});

test('9. Rendering refuses an empty selection outright', () => {
  assert.throws(
    () =>
      renderEmailAlertsConfirmation(loadEmailAlertsTemplate(), {
        email: 'investor@example.com',
        selected: [],
      }),
    /no selected categories/
  );
});

test('10. An invalid email is rejected before any provider call', async () => {
  for (const email of ['', '   ']) {
    const { result, stub } = await sendWith({ selected: ALL, email });
    try {
      assert.equal(result.outcome, 'failed');
      assert.equal(stub.sent.length, 0);
    } finally {
      stub.restore();
    }
  }
});

test('11. Unsupported categories are reported and dropped', () => {
  const { selected, unsupported } = normalizeCategories([
    'press_release',
    'crypto_prices',
    'sec_filing',
    'nonsense',
  ]);
  assert.deepEqual(selected, ['press_releases', 'sec_filings']);
  assert.deepEqual(unsupported, ['crypto_prices', 'nonsense']);
});

test('12. Public payload aliases map onto canonical categories', () => {
  assert.deepEqual(
    normalizeCategories(['press_release', 'sec_filing', 'stock_detail']).selected,
    ALL
  );
  assert.deepEqual(normalizeCategories(['PRESS_RELEASES']).selected, ['press_releases']);
  assert.deepEqual(normalizeCategories(['press_releases', 'press_release']).selected, [
    'press_releases',
  ]);
  assert.deepEqual(normalizeCategories(undefined).selected, []);
});

test('13. Stored boolean columns map to the correct categories and tags', () => {
  assert.deepEqual(
    selectedCategoriesFromRecord({
      pressReleases: true,
      secFilings: false,
      stockDetailEndOfDay: true,
    }),
    ['press_releases', 'stock_information']
  );
  assert.deepEqual(selectedCategoriesFromRecord({}), []);
  assert.equal(CATEGORY_TO_MAILCHIMP_TAG.stock_information, 'STOCK_PRICES');
  assert.equal(CATEGORY_TO_MAILCHIMP_TAG.press_releases, 'PRESS_RELEASES');
  assert.equal(CATEGORY_TO_MAILCHIMP_TAG.sec_filings, 'SEC_FILINGS');
});

test('14. The schema still backs the three category columns', () => {
  const attrs = emailAlertSchema.attributes as Record<string, { type: string }>;
  assert.equal(attrs.pressReleases.type, 'boolean');
  assert.equal(attrs.secFilings.type, 'boolean');
  assert.equal(attrs.stockDetailEndOfDay.type, 'boolean');
  assert.equal(attrs.email.type, 'email');
});

// ---------------------------------------------------------------------------
// 4. Duplicate prevention
// ---------------------------------------------------------------------------

test('15. A new subscriber receives one confirmation', async () => {
  const strapi = createMockStrapi();
  const { result, stub } = await sendWith({ selected: ['press_releases'], strapi });
  try {
    assert.equal(result.outcome, 'sent');
    assert.deepEqual(result.newCategories, ['press_releases']);
    assert.equal(stub.sent.length, 1);
  } finally {
    stub.restore();
  }
});

test('16. An existing subscriber with unchanged preferences gets no duplicate', async () => {
  const strapi = createMockStrapi();
  const first = await sendWith({ selected: ALL, strapi });
  first.stub.restore();
  assert.equal(first.result.outcome, 'sent');

  const second = await sendWith({ selected: ALL, strapi });
  try {
    assert.equal(second.result.outcome, 'skipped_already_confirmed');
    assert.equal(second.stub.sent.length, 0, 'no provider operation at all');
    assert.equal(second.stub.created.length, 0);
  } finally {
    second.stub.restore();
  }
});

test('17. Adding a category sends one email showing the COMPLETE current set', async () => {
  const strapi = createMockStrapi();
  const first = await sendWith({ selected: ['press_releases'], strapi });
  first.stub.restore();

  const second = await sendWith({
    selected: ['press_releases', 'sec_filings'],
    strapi,
  });
  try {
    assert.equal(second.result.outcome, 'sent');
    assert.deepEqual(second.result.newCategories, ['sec_filings'], 'only the gain is new');
    assert.equal(second.stub.sent.length, 1, 'exactly one email');

    // The email shows BOTH categories, not just the newly added one.
    const html = second.stub.content[0].html;
    assert.equal(html.split(SECTION_MARKERS.press_releases).length - 1, 1);
    assert.equal(html.split(SECTION_MARKERS.sec_filings).length - 1, 1);
    assert.equal(html.split(SECTION_MARKERS.stock_information).length - 1, 0);
  } finally {
    second.stub.restore();
  }
});

test('18. Removing a category sends no unnecessary confirmation', async () => {
  const strapi = createMockStrapi();
  const first = await sendWith({ selected: ALL, strapi });
  first.stub.restore();

  const second = await sendWith({ selected: ['press_releases'], strapi });
  try {
    assert.equal(second.result.outcome, 'skipped_already_confirmed');
    assert.equal(second.stub.sent.length, 0);
  } finally {
    second.stub.restore();
  }
});

test('19. Two concurrent identical requests produce exactly one email', async () => {
  const strapi = createMockStrapi();
  const stub = stubMailchimp({ memberStatus: 'subscribed' });
  const service = new EmailAlertConfirmationService();
  try {
    const results = await withTestEnv(() =>
      Promise.all([
        service.sendConfirmation({ strapi, email: 'race@example.com', selected: ALL }),
        service.sendConfirmation({ strapi, email: 'race@example.com', selected: ALL }),
      ])
    );
    const outcomes = results.map((r) => r.outcome).sort();
    assert.equal(stub.sent.length, 1, 'exactly one email despite concurrency');
    assert.ok(outcomes.includes('sent'));
    assert.ok(
      outcomes.includes('skipped_in_flight') ||
        outcomes.includes('skipped_already_confirmed'),
      `second request must be suppressed, got ${JSON.stringify(outcomes)}`
    );
  } finally {
    stub.restore();
  }
});

test('20. Duplicate protection survives a process restart (store-backed)', async () => {
  const backing = new Map<string, unknown>();

  const first = await sendWith({ selected: ALL, strapi: createMockStrapi({ backing }) });
  first.stub.restore();
  assert.equal(first.result.outcome, 'sent');

  // A brand-new service instance stands in for a restarted process: the
  // in-memory claim is gone, only the persisted record remains.
  const stub = stubMailchimp({ memberStatus: 'subscribed' });
  try {
    const result = await withTestEnv(() =>
      new EmailAlertConfirmationService().sendConfirmation({
        strapi: createMockStrapi({ backing }),
        email: 'investor@example.com',
        selected: ALL,
      })
    );
    assert.equal(result.outcome, 'skipped_already_confirmed');
    assert.equal(stub.sent.length, 0);
  } finally {
    stub.restore();
  }
});

test('21. The confirmation record is written BEFORE dispatch', async () => {
  const backing = new Map<string, unknown>();
  const strapi = createMockStrapi({ backing });
  // A send failure must still leave the record, so a retry cannot double-send.
  const { result, stub } = await sendWith({
    selected: ALL,
    strapi,
    failOn: 'send',
  });
  try {
    assert.equal(result.outcome, 'failed');
    assert.equal(backing.size, 1, 'the record was persisted before the send attempt');
  } finally {
    stub.restore();
  }
});

// ---------------------------------------------------------------------------
// 5. Failure handling
// ---------------------------------------------------------------------------

test('22. Provider failures are reported, never thrown at the caller', async () => {
  for (const failOn of ['create', 'setContent', 'send'] as const) {
    const { result, stub } = await sendWith({ selected: ALL, failOn });
    try {
      assert.equal(result.outcome, 'failed', `failOn=${failOn}`);
      assert.ok(result.reason, 'a reason is reported');
    } finally {
      stub.restore();
    }
  }
});

test('23. A missing Mailchimp configuration skips without throwing', async () => {
  const stub = stubMailchimp({ memberStatus: 'subscribed' });
  try {
    const result = await withTestEnv(
      () =>
        new EmailAlertConfirmationService().sendConfirmation({
          strapi: createMockStrapi(),
          email: 'investor@example.com',
          selected: ALL,
        }),
      { MAILCHIMP_LIST_ID: undefined }
    );
    assert.equal(result.outcome, 'skipped_not_configured');
    assert.equal(stub.sent.length, 0);
  } finally {
    stub.restore();
  }
});

test('24. A missing template surfaces a clear error', () => {
  assert.throws(
    () => loadEmailAlertsTemplate(path.join(process.cwd(), 'no-such-template.html')),
    /Email Alerts template not found at:/
  );
});

test('25. A rendering failure cannot leak an unresolved placeholder', () => {
  assert.throws(
    () =>
      renderEmailAlertsConfirmation('<p>{{totally_unknown}}</p>', {
        email: 'investor@example.com',
        selected: ALL,
      }),
    /Unresolved Email Alerts template placeholder: \{\{totally_unknown\}\}/
  );
});

test('26. An untrusted URL is rejected rather than injected into an href', () => {
  assert.equal(validateTemplateUrl('https://www.digipowerx.com/'), 'https://www.digipowerx.com/');
  assert.equal(validateTemplateUrl('*|UNSUB|*'), '*|UNSUB|*');
  assert.equal(validateTemplateUrl('javascript:alert(1)'), null);
  assert.equal(validateTemplateUrl('http://insecure.example.com'), null);
  assert.equal(validateTemplateUrl('https://x.test/" onload="evil()'), null);
  assert.equal(validateTemplateUrl(''), null);

  assert.throws(
    () =>
      renderEmailAlertsConfirmation(loadEmailAlertsTemplate(), {
        email: 'investor@example.com',
        selected: ALL,
        urls: { websiteUrl: 'javascript:alert(1)' },
      }),
    /Invalid or untrusted URL/
  );
});

test('27. The store being unavailable does not block the confirmation', async () => {
  const { result, stub } = await sendWith({
    selected: ALL,
    strapi: createMockStrapi({ disableStore: true }),
  });
  try {
    assert.equal(result.outcome, 'sent');
    assert.equal(stub.sent.length, 1);
  } finally {
    stub.restore();
  }
});

// ---------------------------------------------------------------------------
// 6. Consent and unsubscribe
// ---------------------------------------------------------------------------

test('28. An unsubscribed contact is respected and never resubscribed', async () => {
  for (const status of ['unsubscribed', 'cleaned']) {
    const { result, stub } = await sendWith({
      selected: ALL,
      memberStatus: status,
      email: `gone-${status}@example.com`,
    });
    try {
      assert.equal(result.outcome, 'skipped_unsubscribed', status);
      assert.equal(result.reason, status);
      assert.equal(stub.sent.length, 0, 'no email to an unsubscribed contact');
      assert.equal(stub.created.length, 0, 'no campaign created either');
    } finally {
      stub.restore();
    }
  }
});

test('29. A brand-new address (not yet on the audience) is still confirmed', async () => {
  const { result, stub } = await sendWith({ selected: ALL, memberStatus: null });
  try {
    assert.equal(result.outcome, 'sent');
    assert.equal(stub.sent.length, 1);
  } finally {
    stub.restore();
  }
});

test('30. syncSubscriber uses status_if_new so it cannot silently resubscribe', () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), 'src/services/mailchimp.ts'),
    'utf8'
  );
  const syncBlock = source.slice(source.indexOf('async syncSubscriber'));
  assert.match(syncBlock.slice(0, 900), /status_if_new: 'subscribed'/);
  assert.doesNotMatch(syncBlock.slice(0, 900), /\n\s*status: 'subscribed'/);
});

// ---------------------------------------------------------------------------
// 7. Helpers and existing-workflow protection
// ---------------------------------------------------------------------------

test('31. Subscriber values are HTML-escaped', () => {
  assert.equal(escapeHtml('<script>'), '&lt;script&gt;');
  const html = renderEmailAlertsConfirmation(loadEmailAlertsTemplate(), {
    email: '"><script>alert(1)</script>@example.com',
    selected: ALL,
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
});

test('32. applyAlertConditionals removes whole rows and is structurally neutral', () => {
  const template = loadEmailAlertsTemplate();
  const delta = (html: string) =>
    (html.match(/<tr>/g) || []).length - (html.match(/<\/tr>/g) || []).length;

  // The master template carries its own small <tr>/</tr> delta (rows closed
  // implicitly at </table>, which HTML parsers handle). What matters is that
  // removing a category block does not change it: each marker pair wraps one
  // complete <tr>, so a removal can never leave a table in an invalid state.
  const baseline = delta(template);
  for (const combo of [
    ['press_releases'],
    ['sec_filings'],
    ['stock_information'],
    ['press_releases', 'stock_information'],
  ] as AlertCategory[][]) {
    const rendered = applyAlertConditionals(template, combo);
    assert.equal(
      delta(rendered),
      baseline,
      `removal for ${combo.join('+')} must be structurally neutral`
    );
    for (const category of ALERT_CATEGORIES) {
      if (combo.includes(category)) continue;
      assert.doesNotMatch(rendered, new RegExp(`BEGIN alert:${category}`));
      assert.doesNotMatch(rendered, new RegExp(`END alert:${category}`));
    }
  }
});

test('33. subscriberHash matches the Mailchimp convention', () => {
  // md5 of the lower-cased address, as Mailchimp requires.
  assert.equal(
    subscriberHash('Investor@Example.com'),
    subscriberHash('investor@example.com')
  );
  assert.match(subscriberHash('investor@example.com'), /^[0-9a-f]{32}$/);
});

test('34. The Press Release campaign restriction flag is untouched', () => {
  const source = fs.readFileSync(
    path.resolve(process.cwd(), 'src/services/mailchimp.ts'),
    'utf8'
  );
  // Whatever its value, this audit must not have altered the safeguard's shape.
  assert.match(source, /export const PRESS_RELEASE_EMAIL_ENABLED = (true|false);/);
  assert.match(source, /contentType === 'press-release' && !PRESS_RELEASE_EMAIL_ENABLED/);
});

test('35. Unrelated email workflows remain wired up', () => {
  const indexSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/index.ts'),
    'utf8'
  );
  for (const uid of [
    'api::sec-filing.sec-filing',
    'api::press-release.press-release',
    'api::stock-price.stock-price',
    'api::career.career',
    'api::email-alert.email-alert',
  ]) {
    assert.ok(indexSource.includes(uid), `${uid} lifecycle must remain`);
  }
  // Early Access and Contact Form keep their own independent triggers.
  assert.equal(
    fs.existsSync(
      path.resolve(process.cwd(), 'src/api/early-access/controllers/early-access.ts')
    ),
    true
  );
  assert.equal(
    fs.existsSync(
      path.resolve(
        process.cwd(),
        'src/api/contact-form/content-types/contact-form/lifecycles.ts'
      )
    ),
    true
  );
  assert.equal(
    fs.existsSync(path.resolve(process.cwd(), 'email-templates/early-access.html')),
    true
  );
});

test('36. Confirmation dispatch is a single central call site', () => {
  const indexSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/index.ts'),
    'utf8'
  );
  // One per lifecycle hook (create + update), both delegating to the one service.
  const calls = (indexSource.match(/sendConfirmation\(/g) || []).length;
  assert.equal(calls, 2, 'afterCreate and afterUpdate only');
  assert.doesNotMatch(
    indexSource,
    /for\s*\(.*categor/i,
    'there must be no per-category send loop'
  );
});
