/**
 * Contact Form → "DigipowerX Contacts" audience tests.
 *
 * Every Mailchimp interaction is mocked. No test constructs the real SDK
 * client, so this suite cannot reach the Mailchimp API or send any email.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CONTACT_AUDIENCE_EXPECTED_NAME,
  CONTACT_AUDIENCE_TAG,
  ContactAudienceService,
  PROTECTED_MEMBER_STATUSES,
  buildAudienceMemberPayload,
  classifyMailchimpError,
  maskEmail,
  resolveContactAudienceConfig,
  resolveMarketingConsent,
  subscriberHash,
  type ContactAudienceSubmission,
  type MailchimpAudienceClient,
} from '../src/api/contact-form/services/contact-form-audience';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CONTACTS_AUDIENCE_ID = '981a333baa';
const EMAIL_ALERTS_AUDIENCE_ID = 'd322799d47';

const BASE_CONFIG = {
  apiKey: 'test-marketing-key',
  serverPrefix: 'us17',
  audienceId: CONTACTS_AUDIENCE_ID,
  emailAlertsAudienceId: EMAIL_ALERTS_AUDIENCE_ID,
  automationEnabled: true,
  fromName: 'DigiPowerX',
  fromEmail: 'ir@digipowerx.com',
  replyTo: 'ir@digipowerx.com',
};

/** A submission that HAS explicit consent — only possible once the field exists. */
const CONSENTED: ContactAudienceSubmission = {
  id: 9100,
  documentId: 'doc-consented-0001',
  firstName: 'Jordan',
  lastName: 'Vance',
  companyName: 'Vance Capital',
  title: 'Managing Partner',
  phoneNumber: '+1 555 0101',
  workEmail: 'jordan@vancecapital.test',
  message: 'Please send the latest investor deck.',
  marketingConsent: true,
  marketingConsentAt: '2026-12-31T12:00:00.000Z',
};

/** A submission exactly as the Contact Form produces one TODAY: no consent field. */
const TODAYS_SUBMISSION: ContactAudienceSubmission = {
  id: 9101,
  documentId: 'doc-today-0001',
  firstName: 'Jordan',
  lastName: 'Vance',
  companyName: 'Vance Capital',
  title: 'Managing Partner',
  phoneNumber: '+1 555 0101',
  workEmail: 'jordan@vancecapital.test',
  message: 'Please send the latest investor deck.',
};

const ENV_KEYS = [
  'MAILCHIMP_API_KEY',
  'MAILCHIMP_SERVER_PREFIX',
  'MAILCHIMP_LIST_ID',
  'MAILCHIMP_CONTACTS_AUDIENCE_ID',
  'MAILCHIMP_CONTACTS_AUTOMATION_ENABLED',
  'MAILCHIMP_CONTACTS_FROM_NAME',
  'MAILCHIMP_CONTACTS_FROM_EMAIL',
  'MAILCHIMP_CONTACTS_REPLY_TO',
] as const;

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

interface MockCall {
  method: string;
  listId: string;
  hash: string;
  body?: any;
}

/** Records every call and never performs I/O. */
function createMockClient(options?: {
  existingMember?: { status: string } | null;
  getError?: any;
  setError?: any;
  tagError?: any;
  setResult?: any;
}): { client: MailchimpAudienceClient; calls: MockCall[]; factoryCalls: number } {
  const calls: MockCall[] = [];
  const state = { factoryCalls: 0 };
  const client: MailchimpAudienceClient = {
    async getListMember(listId, hash) {
      calls.push({ method: 'getListMember', listId, hash });
      if (options?.getError) throw options.getError;
      if (options?.existingMember) return options.existingMember;
      const notFound: any = new Error('Resource Not Found');
      notFound.status = 404;
      throw notFound;
    },
    async setListMember(listId, hash, body) {
      calls.push({ method: 'setListMember', listId, hash, body });
      if (options?.setError) throw options.setError;
      return options?.setResult ?? { status: 'pending', email_address: body.email_address };
    },
    async updateListMemberTags(listId, hash, body) {
      calls.push({ method: 'updateListMemberTags', listId, hash, body });
      if (options?.tagError) throw options.tagError;
      return {};
    },
  };
  return { client, calls, get factoryCalls() { return state.factoryCalls; } } as any;
}

function createService(
  client: MailchimpAudienceClient,
  onFactory?: () => void
): ContactAudienceService {
  return new ContactAudienceService({
    clientFactory: () => {
      onFactory?.();
      return client;
    },
    timeoutMs: 200,
  });
}

/** Core store backed by a Map, like Strapi's. */
function createMockStrapi(): { strapi: any; store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  const strapi = {
    store({ type, name }: { type: string; name: string }) {
      const prefix = `${type}_${name}_`;
      return {
        async get({ key }: { key: string }) {
          return store.has(prefix + key) ? store.get(prefix + key) : null;
        },
        async set({ key, value }: { key: string; value: unknown }) {
          store.set(prefix + key, value);
        },
      };
    },
  };
  return { strapi, store };
}

function sdkError(status: number, detail?: string): any {
  const error: any = new Error(detail || `HTTP ${status}`);
  error.status = status;
  error.response = { status, body: { detail: detail || `HTTP ${status}` } };
  return error;
}

function networkError(code: string): any {
  const error: any = new Error(code);
  error.code = code;
  return error;
}

const repo = (...p: string[]) => path.resolve(process.cwd(), ...p);

// ---------------------------------------------------------------------------
// 1. The dedicated audience ID is used
// ---------------------------------------------------------------------------

test('1. The dedicated audience ID is the one written to', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.contactUpserted, true);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.listId, CONTACTS_AUDIENCE_ID, `${call.method} used the wrong audience`);
  }
});

test('2. The Email Alerts audience is never addressed', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(
    calls.some((c) => c.listId === EMAIL_ALERTS_AUDIENCE_ID),
    false,
    'the Email Alerts audience must never be touched'
  );
});

test('3. A configuration that points the Contacts audience at Email Alerts is refused', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: { ...BASE_CONFIG, audienceId: EMAIL_ALERTS_AUDIENCE_ID },
  });

  assert.equal(result.reason, 'audience_id_collision');
  assert.equal(result.attempted, false);
  assert.equal(calls.length, 0, 'not a single API call may be made');
});

test('4. The Email Alerts environment variable is read but never written', () => {
  const config = withEnv(
    {
      MAILCHIMP_API_KEY: 'k',
      MAILCHIMP_SERVER_PREFIX: 'us17',
      MAILCHIMP_LIST_ID: EMAIL_ALERTS_AUDIENCE_ID,
      MAILCHIMP_CONTACTS_AUDIENCE_ID: CONTACTS_AUDIENCE_ID,
      MAILCHIMP_CONTACTS_AUTOMATION_ENABLED: 'true',
    },
    () => resolveContactAudienceConfig()
  );
  assert.equal(config.audienceId, CONTACTS_AUDIENCE_ID);
  assert.equal(config.emailAlertsAudienceId, EMAIL_ALERTS_AUDIENCE_ID);
  assert.notEqual(config.audienceId, config.emailAlertsAudienceId);

  // The module must not reference the Email Alerts workflow at all.
  const source = fs.readFileSync(
    repo('src/api/contact-form/services/contact-form-audience.ts'),
    'utf8'
  );
  assert.doesNotMatch(source, /email-alert\.|EmailAlert|email_alerts-unified/);
  assert.doesNotMatch(
    source,
    /campaigns[.](create|setContent|send)/,
    'must not create or send campaigns'
  );
});

// ---------------------------------------------------------------------------
// New and existing contacts
// ---------------------------------------------------------------------------

test('5. A new contact is added as pending, never as subscribed', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  const upsert = calls.find((c) => c.method === 'setListMember');
  assert.ok(upsert, 'the contact must be upserted');
  assert.equal(upsert!.body.status_if_new, 'pending');
  assert.equal(upsert!.body.status, undefined, 'status must never be forced');
  assert.equal(result.memberStatus, 'pending');
  assert.equal(result.contactUpserted, true);
});

test('6. An already-subscribed contact is left alone', async () => {
  const { client, calls } = createMockClient({ existingMember: { status: 'subscribed' } });
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.reason, 'already_subscribed');
  assert.equal(result.contactUpserted, false);
  assert.equal(
    calls.some((c) => c.method === 'setListMember'),
    false,
    're-upserting would re-enter the contact into the automation'
  );
});

test('7. A pending contact is not nudged again', async () => {
  const { client, calls } = createMockClient({ existingMember: { status: 'pending' } });
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.reason, 'already_pending');
  assert.equal(result.automationEligible, false, 'pending is not yet eligible');
  assert.equal(calls.some((c) => c.method === 'setListMember'), false);
});

test('8. Unsubscribed, cleaned and archived contacts are never resubscribed', async () => {
  for (const status of PROTECTED_MEMBER_STATUSES) {
    const { client, calls } = createMockClient({ existingMember: { status } });
    const { strapi } = createMockStrapi();

    const result = await createService(client).syncContact({
      strapi,
      submission: { ...CONSENTED, documentId: `doc-${status}` },
      configOverrides: BASE_CONFIG,
    });

    assert.equal(result.contactUpserted, false, `${status} must not be upserted`);
    assert.equal(result.memberStatus, status);
    assert.match(result.reason, /^existing_/, `${status} must report an existing_* reason`);
    assert.equal(
      calls.some((c) => c.method === 'setListMember'),
      false,
      `${status} must trigger no write`
    );
  }
});

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

test('9. A submission as the form produces one today carries no consent', () => {
  const decision = resolveMarketingConsent(TODAYS_SUBMISSION);
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'consent_field_absent');
});

test('10. Missing consent performs no audience operation at all', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();
  let factoryUsed = 0;

  const result = await createService(client, () => {
    factoryUsed += 1;
  }).syncContact({
    strapi,
    submission: TODAYS_SUBMISSION,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.reason, 'consent_field_absent');
  assert.equal(result.consentVerified, false);
  assert.equal(result.attempted, false);
  assert.equal(calls.length, 0, 'no API call may be made');
  assert.equal(factoryUsed, 0, 'no client may even be constructed');
});

test('11. An explicit refusal is distinguished from a missing field', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: { ...CONSENTED, marketingConsent: false },
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.reason, 'consent_not_granted');
  assert.equal(calls.length, 0);

  // Truthy string forms count as consent; everything else does not.
  for (const yes of [true, 'true', 'yes', '1', 'on', 'TRUE']) {
    assert.equal(resolveMarketingConsent({ marketingConsent: yes as any }).granted, true, String(yes));
  }
  for (const no of [false, 'false', 'no', '0', 'off', '', null, undefined]) {
    assert.equal(resolveMarketingConsent({ marketingConsent: no as any }).granted, false, String(no));
  }
});

test('12. Consent is checked before configuration, so a config fix cannot subscribe anyone', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: TODAYS_SUBMISSION,
    // Deliberately broken configuration AND no consent.
    configOverrides: { ...BASE_CONFIG, apiKey: '', audienceId: '' },
  });

  assert.equal(result.reason, 'consent_field_absent', 'consent must be reported first');
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// Duplicate protection
// ---------------------------------------------------------------------------

test('13. A duplicate lifecycle event performs no second audience operation', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();
  const service = createService(client);

  const first = await service.syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });
  const second = await service.syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(first.contactUpserted, true);
  assert.equal(second.reason, 'duplicate_suppressed');
  assert.equal(second.attempted, false);
  assert.equal(
    calls.filter((c) => c.method === 'setListMember').length,
    1,
    'exactly one upsert for one document'
  );
});

test('14. The duplicate marker is persistent, so a restart does not resend', async () => {
  const { client, calls } = createMockClient();
  const { strapi, store } = createMockStrapi();

  await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  const keys = [...store.keys()];
  assert.equal(keys.length, 1, 'a marker must be written');
  assert.match(keys[0], /^core_contact-form-audience_synced_/);

  // A brand-new service instance stands in for a restarted process.
  const second = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });
  assert.equal(second.reason, 'duplicate_suppressed');
  assert.equal(calls.filter((c) => c.method === 'setListMember').length, 1);
});

test('15. Concurrent events for one document collapse to a single operation', async () => {
  let resolveUpsert: (v: any) => void = () => {};
  const gate = new Promise((r) => {
    resolveUpsert = r;
  });
  const calls: MockCall[] = [];
  const client: MailchimpAudienceClient = {
    async getListMember(listId, hash) {
      calls.push({ method: 'getListMember', listId, hash });
      const e: any = new Error('Not Found');
      e.status = 404;
      throw e;
    },
    async setListMember(listId, hash, body) {
      calls.push({ method: 'setListMember', listId, hash, body });
      await gate;
      return { status: 'pending' };
    },
    async updateListMemberTags(listId, hash, body) {
      calls.push({ method: 'updateListMemberTags', listId, hash, body });
      return {};
    },
  };
  const { strapi } = createMockStrapi();
  const service = new ContactAudienceService({ clientFactory: () => client, timeoutMs: 5000 });

  const a = service.syncContact({ strapi, submission: CONSENTED, configOverrides: BASE_CONFIG });
  const b = service.syncContact({ strapi, submission: CONSENTED, configOverrides: BASE_CONFIG });
  resolveUpsert({ status: 'pending' });
  const [first, second] = await Promise.all([a, b]);

  const upserts = calls.filter((c) => c.method === 'setListMember').length;
  assert.equal(upserts, 1, 'only one upsert may reach Mailchimp');
  assert.equal(
    [first.reason, second.reason].includes('duplicate_suppressed'),
    true,
    'one of the two must be suppressed'
  );
});

// ---------------------------------------------------------------------------
// Failure handling
// ---------------------------------------------------------------------------

test('16. A missing API key stops the workflow without an API call', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: { ...BASE_CONFIG, apiKey: '' },
  });

  assert.equal(result.reason, 'missing_api_credentials');
  assert.equal(result.consentVerified, true);
  assert.equal(calls.length, 0);
  assert.match(result.error ?? '', /MAILCHIMP_API_KEY/);
  assert.doesNotMatch(result.error ?? '', /test-marketing-key/, 'never echo the key');
});

test('17. A missing audience ID stops the workflow without an API call', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: { ...BASE_CONFIG, audienceId: '' },
  });

  assert.equal(result.reason, 'missing_audience_id');
  assert.equal(calls.length, 0);
});

test('18. An invalid audience ID is reported, not retried blindly', async () => {
  const { client } = createMockClient({ setError: sdkError(404, 'Resource Not Found') });
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.reason, 'invalid_audience_id');
  assert.equal(result.contactUpserted, false);
  assert.equal(result.attempted, true);
});

test('19. Invalid API credentials are classified as an auth failure', async () => {
  for (const status of [401, 403]) {
    const { client } = createMockClient({ setError: sdkError(status, 'API Key Invalid') });
    const { strapi } = createMockStrapi();

    const result = await createService(client).syncContact({
      strapi,
      submission: { ...CONSENTED, documentId: `doc-auth-${status}` },
      configOverrides: BASE_CONFIG,
    });

    assert.equal(result.reason, 'auth_failed', `HTTP ${status}`);
    assert.equal(result.contactUpserted, false);
  }
});

test('20. A timeout is reported as a timeout, not as a success', async () => {
  const slowClient: MailchimpAudienceClient = {
    async getListMember() {
      const e: any = new Error('Not Found');
      e.status = 404;
      throw e;
    },
    async setListMember() {
      await new Promise((r) => setTimeout(r, 1000));
      return { status: 'pending' };
    },
    async updateListMemberTags() {
      return {};
    },
  };
  const { strapi } = createMockStrapi();
  const service = new ContactAudienceService({
    clientFactory: () => slowClient,
    timeoutMs: 50,
  });

  const result = await service.syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.reason, 'timeout');
  assert.equal(result.contactUpserted, false);
  assert.equal(result.emailSent, false);
});

test('21. Rate limiting is classified and never treated as delivery', async () => {
  const { client } = createMockClient({ setError: sdkError(429, 'Too Many Requests') });
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.reason, 'rate_limited');
  assert.equal(result.contactUpserted, false);
});

test('22. API rejections and outages are classified', async () => {
  assert.equal(classifyMailchimpError(sdkError(400, 'Invalid Resource')).reason, 'api_rejected');
  assert.equal(classifyMailchimpError(sdkError(500)).reason, 'api_rejected');
  assert.equal(classifyMailchimpError(sdkError(503)).reason, 'api_rejected');
  assert.equal(classifyMailchimpError(networkError('ETIMEDOUT')).reason, 'timeout');
  assert.equal(classifyMailchimpError(networkError('ECONNABORTED')).reason, 'timeout');
  assert.equal(classifyMailchimpError(networkError('ENOTFOUND')).reason, 'network_error');
  assert.equal(classifyMailchimpError(sdkError(429)).reason, 'rate_limited');
  assert.equal(classifyMailchimpError(sdkError(404)).reason, 'invalid_audience_id');
});

test('23. A tagging failure does not invalidate a successful upsert', async () => {
  const { client } = createMockClient({ tagError: sdkError(500, 'tag service down') });
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.contactUpserted, true, 'the contact was still added');
  assert.equal(result.reason, 'contact_upserted');
});

test('24. A lookup failure that is not a 404 aborts before writing', async () => {
  const { client, calls } = createMockClient({ getError: sdkError(429, 'Too Many Requests') });
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.reason, 'rate_limited');
  assert.equal(
    calls.some((c) => c.method === 'setListMember'),
    false,
    'an unknown existing status must never be overwritten'
  );
});

// ---------------------------------------------------------------------------
// Field mapping and data minimisation
// ---------------------------------------------------------------------------

test('25. Fields map onto the audience merge fields; the enquiry never does', () => {
  const payload = buildAudienceMemberPayload(CONSENTED, { includeCompanyAndTitle: true }) as any;

  assert.equal(payload.email_address, 'jordan@vancecapital.test');
  assert.equal(payload.merge_fields.FNAME, 'Jordan');
  assert.equal(payload.merge_fields.LNAME, 'Vance');
  assert.equal(payload.merge_fields.PHONE, '+1 555 0101');
  assert.equal(payload.merge_fields.COMPANY, 'Vance Capital');
  assert.equal(payload.merge_fields.TITLE, 'Managing Partner');

  const serialised = JSON.stringify(payload);
  assert.doesNotMatch(serialised, /investor deck/, 'the enquiry message must never be mapped');
  assert.equal(payload.merge_fields.ADDRESS, undefined, 'no postal address is collected');
  assert.equal(payload.merge_fields.MESSAGE, undefined);
});

test('26. COMPANY and TITLE are omitted unless the audience has those merge fields', () => {
  const payload = buildAudienceMemberPayload(CONSENTED) as any;
  assert.equal(payload.merge_fields.COMPANY, undefined);
  assert.equal(payload.merge_fields.TITLE, undefined);
  assert.equal(payload.merge_fields.FNAME, 'Jordan');
});

test('27. The email address is the primary identifier and is normalised', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();

  await createService(client).syncContact({
    strapi,
    submission: { ...CONSENTED, workEmail: '  Jordan@VanceCapital.TEST  ' },
    configOverrides: BASE_CONFIG,
  });

  const upsert = calls.find((c) => c.method === 'setListMember')!;
  assert.equal(upsert.body.email_address, 'jordan@vancecapital.test');
  assert.equal(upsert.hash, subscriberHash('jordan@vancecapital.test'));
  assert.equal(subscriberHash('A@B.test'), subscriberHash('a@b.TEST'));
});

test('28. A missing or invalid address is rejected before any API call', async () => {
  for (const [email, reason] of [
    ['', 'missing_email'],
    ['   ', 'missing_email'],
    ['not-an-address', 'invalid_email'],
    ['missing@domain', 'invalid_email'],
  ] as const) {
    const { client, calls } = createMockClient();
    const { strapi } = createMockStrapi();

    const result = await createService(client).syncContact({
      strapi,
      submission: { ...CONSENTED, workEmail: email, documentId: `doc-${reason}-${email.length}` },
      configOverrides: BASE_CONFIG,
    });

    assert.equal(result.reason, reason, JSON.stringify(email));
    assert.equal(calls.length, 0);
  }
});

test('29. Logs mask the contact address', () => {
  assert.equal(maskEmail('jordan@vancecapital.test'), 'jo****@vancecapital.test');
  assert.equal(maskEmail('a@b.test'), 'a*@b.test');
  assert.equal(maskEmail('not-an-address'), '(invalid)');
});

// ---------------------------------------------------------------------------
// Never claim delivery
// ---------------------------------------------------------------------------

test('30. A successful upsert never claims the automation ran or email was sent', async () => {
  const { client } = createMockClient();
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.contactUpserted, true);
  assert.equal(result.automationTriggered, false);
  assert.equal(result.emailSent, false);
  assert.equal(result.emailDelivered, false);
  // A pending contact has not confirmed, so it is not automation-eligible.
  assert.equal(result.automationEligible, false);
});

test('31. Only a confirmed subscriber is reported as automation-eligible', async () => {
  const { client } = createMockClient({ setResult: { status: 'subscribed' } });
  const { strapi } = createMockStrapi();

  const result = await createService(client).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: BASE_CONFIG,
  });

  assert.equal(result.memberStatus, 'subscribed');
  assert.equal(result.automationEligible, true);
  assert.equal(result.automationTriggered, false, 'still not evidence the journey ran');
  assert.equal(result.emailDelivered, false);
});

// ---------------------------------------------------------------------------
// The master switch
// ---------------------------------------------------------------------------

test('32. The workflow is inert while the master switch is off', async () => {
  const { client, calls } = createMockClient();
  const { strapi } = createMockStrapi();
  let factoryUsed = 0;

  const result = await createService(client, () => {
    factoryUsed += 1;
  }).syncContact({
    strapi,
    submission: CONSENTED,
    configOverrides: { ...BASE_CONFIG, automationEnabled: false },
  });

  assert.equal(result.reason, 'automation_disabled');
  assert.equal(result.attempted, false);
  assert.equal(calls.length, 0);
  assert.equal(factoryUsed, 0);
});

test('33. The master switch defaults to off and only "true" opens it', () => {
  for (const value of [undefined, '', 'false', 'FALSE', '0', 'yes', '1', 'on']) {
    const config = withEnv({ MAILCHIMP_CONTACTS_AUTOMATION_ENABLED: value }, () =>
      resolveContactAudienceConfig()
    );
    assert.equal(config.automationEnabled, false, `"${value}" must not enable it`);
  }
  for (const value of ['true', 'TRUE', ' true ']) {
    const config = withEnv({ MAILCHIMP_CONTACTS_AUTOMATION_ENABLED: value }, () =>
      resolveContactAudienceConfig()
    );
    assert.equal(config.automationEnabled, true, `"${value}" must enable it`);
  }
});

test('34. The shipped .env.example keeps the switch off', () => {
  const envExample = fs.readFileSync(repo('.env.example'), 'utf8');
  assert.match(envExample, /^MAILCHIMP_CONTACTS_AUTOMATION_ENABLED=false\r?$/m);
  assert.match(envExample, /^MAILCHIMP_CONTACTS_AUDIENCE_ID=\r?$/m);
  assert.match(envExample, /^MAILCHIMP_LIST_ID=/m, 'Email Alerts config must remain');
  assert.match(envExample, /^MAILCHIMP_API_KEY=/m);
  assert.match(envExample, /^MAILCHIMP_SERVER_PREFIX=/m);
  // No second API key variable was introduced.
  assert.equal(
    (envExample.match(/^MAILCHIMP_[A-Z_]*API_KEY=/gm) || []).filter(
      (l) => !l.startsWith('MAILCHIMP_TRANSACTIONAL')
    ).length,
    1,
    'exactly one Marketing API key variable'
  );
});

// ---------------------------------------------------------------------------
// Regression protection for the existing workflows
// ---------------------------------------------------------------------------

test('35. Admin and customer notifications still go through Resend', () => {
  const source = fs.readFileSync(
    repo('src/api/contact-form/services/contact-form-notification.ts'),
    'utf8'
  );
  assert.match(source, /import \{ Resend \} from 'resend'/);
  assert.match(source, /resendFactory: \(key\) => new Resend\(key\)/);
  assert.doesNotMatch(source, /mailchimp_marketing/, 'the notification path must stay off Mailchimp');

  const pkg = JSON.parse(fs.readFileSync(repo('package.json'), 'utf8'));
  assert.ok(pkg.dependencies.resend, 'Resend must remain a dependency');
  assert.ok(pkg.dependencies['@mailchimp/mailchimp_marketing']);
});

test('36. No second lifecycle trigger was introduced', () => {
  const source = fs.readFileSync(
    repo('src/api/contact-form/content-types/contact-form/lifecycles.ts'),
    'utf8'
  );
  assert.equal((source.match(/async afterCreate\(/g) || []).length, 1);
  assert.equal((source.match(/async afterUpdate\(/g) || []).length, 1);
  assert.equal((source.match(/syncContact\(/g) || []).length, 1, 'exactly one audience call');
  // The audience step sits inside the existing afterCreate, after the emails.
  const notifyAt = source.indexOf('sendSubmissionNotifications');
  const audienceAt = source.indexOf('syncContact(');
  assert.ok(notifyAt > 0 && audienceAt > notifyAt, 'emails are dispatched first');

  // afterUpdate still sends nothing.
  const afterUpdate = source.slice(source.indexOf('async afterUpdate('));
  assert.doesNotMatch(afterUpdate, /sendSubmissionNotifications|syncContact\(/);

  // The controller remains the stock core controller.
  const controller = fs.readFileSync(
    repo('src/api/contact-form/controllers/contact-form.ts'),
    'utf8'
  );
  assert.match(controller, /createCoreController\('api::contact-form\.contact-form'\)/);
  assert.doesNotMatch(controller, /syncContact|sendSubmissionNotifications/);
});

test('37. The existing Contact Form schema and validation are unchanged', () => {
  const schema = JSON.parse(
    fs.readFileSync(
      repo('src/api/contact-form/content-types/contact-form/schema.json'),
      'utf8'
    )
  );
  assert.deepEqual(Object.keys(schema.attributes).sort(), [
    'companyName',
    'firstName',
    'lastName',
    'message',
    'phoneNumber',
    'title',
    'workEmail',
  ]);
  assert.equal(schema.options.draftAndPublish, true);
  // This backend-only task must NOT have invented a consent attribute.
  assert.equal(schema.attributes.marketingConsent, undefined);
});

test('38. The Email Alerts template and service are untouched by this workflow', () => {
  assert.ok(
    fs.existsSync(repo('email-templates/email-alerts-unified-confirmation.html')),
    'the Email Alerts template must still exist'
  );
  assert.ok(fs.existsSync(repo('email-templates/contact-form/customer-confirmation.html')));
  assert.ok(fs.existsSync(repo('email-templates/contact-form/admin-notification.html')));

  const audience = fs.readFileSync(
    repo('src/api/contact-form/services/contact-form-audience.ts'),
    'utf8'
  );
  assert.doesNotMatch(audience, /email-alerts-unified-confirmation/);
  assert.doesNotMatch(audience, /customer-confirmation\.html/);
});

test('39. The audience name this service expects is recorded exactly', () => {
  assert.equal(CONTACT_AUDIENCE_EXPECTED_NAME, 'DigipowerX Contacts');
  assert.equal(CONTACT_AUDIENCE_TAG, 'CONTACT_FORM');
  // The tag must not collide with the Email Alerts tags on the other audience.
  for (const alertTag of ['EARLY_ACCESS', 'PRESS_RELEASES', 'SEC_FILINGS', 'STOCK_PRICES']) {
    assert.notEqual(CONTACT_AUDIENCE_TAG, alertTag);
  }
});
