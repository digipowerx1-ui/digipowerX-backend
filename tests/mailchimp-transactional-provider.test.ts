/**
 * Mailchimp Transactional provider — preparation-phase tests.
 *
 * Every test is fully mocked: the SDK is never constructed against a real key
 * and no HTTP request is ever made, so this suite cannot send email.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CONTACT_EMAIL_PROVIDERS,
  DEFAULT_CONTACT_EMAIL_PROVIDER,
  DEFAULT_TRANSACTIONAL_TIMEOUT_MS,
  MANDRILL_STATUSES,
  buildMandrillMessage,
  createContactEmailClient,
  createMailchimpTransactionalClient,
  mapMandrillResponse,
  parseFromAddress,
  resolveContactEmailProvider,
  resolveMailchimpTransactionalConfig,
  type MandrillLike,
} from '../src/api/contact-form/services/providers/mailchimp-transactional';
import {
  ContactFormNotificationService,
  CUSTOMER_CONFIRMATION_SUBJECT,
  buildEmailSubject,
  type ContactFormSubmission,
  type ResendEmailClient,
  type ResendEmailSendPayload,
} from '../src/api/contact-form/services/contact-form-notification';

const SAMPLE_SUBMISSION: ContactFormSubmission = {
  // documentId is what the per-channel dispatch guard keys on.
  id: 9001,
  documentId: 'test-document-transactional',
  firstName: 'Jordan',
  lastName: 'Vance',
  companyName: 'Vance Capital',
  title: 'Managing Partner',
  phoneNumber: '+1 555 0101',
  workEmail: 'jordan@vancecapital.test',
  message: 'Please send the latest investor deck.',
  createdAt: '2026-12-31T12:00:00.000Z',
};

const TEST_CONFIG = {
  apiKey: 'test-transport-key',
  to: 'admin@digipowerx.test',
  from: 'DigiPowerX <no-reply@digipowerx.test>',
  customerReplyTo: 'ir@digipowerx.test',
  websiteUrl: 'https://www.digipowerx.com/',
  privacyPolicyUrl: 'https://www.digipowerx.com/',
  assetBaseUrl: 'https://www.digipowerx.com/',
  companyName: 'DigiPowerX',
  companyMailingAddress: 'Miami, Florida, USA',
};

const TRANSACTIONAL_CONFIG = {
  apiKey: 'test-transactional-key',
  fromEmail: 'no-reply@digipowerx.test',
  fromName: 'DigiPowerX',
  replyTo: 'ir@digipowerx.test',
};

const ENV_KEYS = [
  'CONTACT_EMAIL_PROVIDER',
  'MAILCHIMP_TRANSACTIONAL_API_KEY',
  'MAILCHIMP_TRANSACTIONAL_FROM_EMAIL',
  'MAILCHIMP_TRANSACTIONAL_FROM_NAME',
  'MAILCHIMP_TRANSACTIONAL_REPLY_TO',
] as const;

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const [k, v] of Object.entries(overrides)) {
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
  }
}

/** A stub standing in for the SDK client. Records every call; sends nothing. */
function createMandrillStub(
  respond: (body: { message: Record<string, unknown> }) => unknown | Promise<unknown>
): MandrillLike & { calls: Array<Record<string, unknown>>; keys: string[] } {
  const calls: Array<Record<string, unknown>> = [];
  const keys: string[] = [];
  return {
    calls,
    keys,
    requestConfig: {},
    messages: {
      async send(body) {
        calls.push(body.message);
        return respond(body);
      },
    },
  };
}

function stubFactory(
  stub: MandrillLike,
  seenKeys?: string[]
): (apiKey: string) => MandrillLike {
  return (apiKey: string) => {
    seenKeys?.push(apiKey);
    return stub;
  };
}

/** Builds a transactional-backed transport for the notification service. */
function transactionalTransport(
  respond: (body: { message: Record<string, unknown> }) => unknown,
  seenKeys?: string[]
) {
  const stub = createMandrillStub(respond);
  const client = createMailchimpTransactionalClient(undefined, {
    config: TRANSACTIONAL_CONFIG,
    factory: stubFactory(stub, seenKeys),
  });
  return { stub, client: client as unknown as ResendEmailClient };
}

const ACCEPTED = [{ email: 'x@y.test', status: 'sent', _id: 'mandrill-id-1' }];

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test('1. Missing configuration is reported by name, never by value', () => {
  const config = withEnv(
    {
      MAILCHIMP_TRANSACTIONAL_API_KEY: undefined,
      MAILCHIMP_TRANSACTIONAL_FROM_EMAIL: undefined,
      MAILCHIMP_TRANSACTIONAL_FROM_NAME: undefined,
      MAILCHIMP_TRANSACTIONAL_REPLY_TO: undefined,
    },
    () => resolveMailchimpTransactionalConfig()
  );
  assert.equal(config.isConfigured, false);
  assert.deepEqual(config.missingKeys, [
    'MAILCHIMP_TRANSACTIONAL_API_KEY',
    'MAILCHIMP_TRANSACTIONAL_FROM_EMAIL',
  ]);
  assert.equal(config.apiKey, '');
});

test('2. Creating the client without configuration throws instead of sending nothing', () => {
  withEnv(
    {
      MAILCHIMP_TRANSACTIONAL_API_KEY: undefined,
      MAILCHIMP_TRANSACTIONAL_FROM_EMAIL: undefined,
    },
    () => {
      assert.throws(
        () => createMailchimpTransactionalClient(),
        /Mailchimp Transactional is not configured\. Missing: MAILCHIMP_TRANSACTIONAL_API_KEY, MAILCHIMP_TRANSACTIONAL_FROM_EMAIL/
      );
    }
  );
});

test('3. Name and reply-to are optional; only key and sender are required', () => {
  const config = withEnv(
    {
      MAILCHIMP_TRANSACTIONAL_API_KEY: 'k',
      MAILCHIMP_TRANSACTIONAL_FROM_EMAIL: 'a@b.test',
      MAILCHIMP_TRANSACTIONAL_FROM_NAME: undefined,
      MAILCHIMP_TRANSACTIONAL_REPLY_TO: undefined,
    },
    () => resolveMailchimpTransactionalConfig()
  );
  assert.equal(config.isConfigured, true);
  assert.deepEqual(config.missingKeys, []);
});

test('4. The SDK receives the configured key and a bounded request timeout', () => {
  const seenKeys: string[] = [];
  const stub = createMandrillStub(() => ACCEPTED);
  createMailchimpTransactionalClient(undefined, {
    config: TRANSACTIONAL_CONFIG,
    factory: stubFactory(stub, seenKeys),
  });
  assert.deepEqual(seenKeys, ['test-transactional-key']);
  // The SDK ships a 300s default, which is unusable inside a lifecycle hook.
  assert.equal(stub.requestConfig?.timeout, DEFAULT_TRANSACTIONAL_TIMEOUT_MS);
  assert.ok(
    (stub.requestConfig?.timeout as number) < 300000,
    'must override the SDK default'
  );
});

// ---------------------------------------------------------------------------
// Provider selection
// ---------------------------------------------------------------------------

test('5. Resend is the default provider when nothing is configured', () => {
  assert.equal(DEFAULT_CONTACT_EMAIL_PROVIDER, 'resend');
  withEnv({ CONTACT_EMAIL_PROVIDER: undefined }, () => {
    assert.equal(resolveContactEmailProvider(), 'resend');
  });
  withEnv({ CONTACT_EMAIL_PROVIDER: '' }, () => {
    assert.equal(resolveContactEmailProvider(), 'resend');
  });
});

test('6. createContactEmailClient returns the Resend client by default', () => {
  const resendCalls: string[] = [];
  const resendClient = { emails: { send: async () => ({ data: { id: 'r' } }) } };
  const client = withEnv({ CONTACT_EMAIL_PROVIDER: undefined }, () =>
    createContactEmailClient('resend-key', {
      resendFactory: (key) => {
        resendCalls.push(key);
        return resendClient as unknown as ResendEmailClient;
      },
    })
  );
  assert.equal(client, resendClient, 'the Resend client must be used verbatim');
  assert.deepEqual(resendCalls, ['resend-key']);
});

test('7. Transactional is used ONLY when explicitly selected', () => {
  const resendClient = { emails: { send: async () => ({ data: { id: 'r' } }) } };
  const stub = createMandrillStub(() => ACCEPTED);

  const client = withEnv(
    {
      CONTACT_EMAIL_PROVIDER: 'mailchimp_transactional',
      MAILCHIMP_TRANSACTIONAL_API_KEY: 'k',
      MAILCHIMP_TRANSACTIONAL_FROM_EMAIL: 'a@b.test',
    },
    () =>
      createContactEmailClient('resend-key', {
        resendFactory: () => resendClient as unknown as ResendEmailClient,
        factory: stubFactory(stub),
      })
  );
  assert.notEqual(client, resendClient, 'must not be the Resend client');
});

test('8. An unrecognised provider is a hard error, never a silent fall back', () => {
  for (const bad of ['mandrill', 'sendgrid', 'mailchimp', 'resend2', 'true']) {
    withEnv({ CONTACT_EMAIL_PROVIDER: bad }, () => {
      assert.throws(
        () => resolveContactEmailProvider(),
        /Unknown CONTACT_EMAIL_PROVIDER/,
        `"${bad}" must be rejected`
      );
    });
  }
  assert.deepEqual([...CONTACT_EMAIL_PROVIDERS], ['resend', 'mailchimp_transactional']);
});

test('9. Selecting Transactional without configuration throws rather than using Resend', () => {
  withEnv(
    {
      CONTACT_EMAIL_PROVIDER: 'mailchimp_transactional',
      MAILCHIMP_TRANSACTIONAL_API_KEY: undefined,
      MAILCHIMP_TRANSACTIONAL_FROM_EMAIL: undefined,
    },
    () => {
      assert.throws(
        () =>
          createContactEmailClient('resend-key', {
            resendFactory: () =>
              ({ emails: { send: async () => ({ data: { id: 'r' } }) } }) as unknown as ResendEmailClient,
          }),
        /Mailchimp Transactional is not configured/
      );
    }
  );
});

test('10. The live service still defaults to Resend (migration is not active)', () => {
  const source = fs.readFileSync(
    path.resolve(
      process.cwd(),
      'src/api/contact-form/services/contact-form-notification.ts'
    ),
    'utf8'
  );
  // Resend must remain installed, imported and the default transport.
  assert.match(source, /import \{ Resend \} from 'resend'/);
  assert.match(source, /resendFactory: \(key\) => new Resend\(key\)/);

  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  );
  assert.ok(pkg.dependencies.resend, 'the resend dependency must remain');
  assert.ok(
    pkg.dependencies['@mailchimp/mailchimp_transactional'],
    'the transactional SDK must be installed'
  );

  // And with no provider configured, selection still resolves to Resend.
  withEnv({ CONTACT_EMAIL_PROVIDER: undefined }, () => {
    assert.equal(resolveContactEmailProvider(), 'resend');
  });
});

// ---------------------------------------------------------------------------
// Payload mapping
// ---------------------------------------------------------------------------

test('11. A display-name sender is split into from_email and from_name', () => {
  assert.deepEqual(parseFromAddress('DigiPowerX <no-reply@digipowerx.test>'), {
    name: 'DigiPowerX',
    email: 'no-reply@digipowerx.test',
  });
  assert.deepEqual(parseFromAddress('"DigiPowerX" <a@b.test>'), {
    name: 'DigiPowerX',
    email: 'a@b.test',
  });
  assert.deepEqual(parseFromAddress('plain@b.test'), {
    name: '',
    email: 'plain@b.test',
  });
});

test('12. Recipients, sender and reply-to map onto the Mandrill message', () => {
  const payload: ResendEmailSendPayload = {
    from: 'DigiPowerX <no-reply@digipowerx.test>',
    to: 'admin@digipowerx.test',
    subject: 'Subject line',
    html: '<p>body</p>',
    text: 'body',
    replyTo: 'jordan@vancecapital.test',
  };
  const message = buildMandrillMessage(payload, TRANSACTIONAL_CONFIG) as any;

  assert.equal(message.from_email, 'no-reply@digipowerx.test');
  assert.equal(message.from_name, 'DigiPowerX');
  assert.equal(message.subject, 'Subject line');
  assert.equal(message.html, '<p>body</p>');
  assert.equal(message.text, 'body');
  assert.deepEqual(message.to, [
    { email: 'admin@digipowerx.test', type: 'to' },
  ]);
  // A per-message reply-to wins over the configured default.
  assert.deepEqual(message.headers, { 'Reply-To': 'jordan@vancecapital.test' });
  // Contact Form mail goes to one party only.
  assert.equal(message.preserve_recipients, false);
});

test('13. The configured reply-to is used when the message supplies none', () => {
  const message = buildMandrillMessage(
    {
      from: 'no-reply@digipowerx.test',
      to: ['a@b.test', 'c@d.test'],
      subject: 's',
      html: 'h',
      text: 't',
    },
    TRANSACTIONAL_CONFIG
  ) as any;
  assert.deepEqual(message.headers, { 'Reply-To': 'ir@digipowerx.test' });
  assert.deepEqual(message.to, [
    { email: 'a@b.test', type: 'to' },
    { email: 'c@d.test', type: 'to' },
  ]);
});

test('14. No Reply-To header is set when neither message nor config provides one', () => {
  const message = buildMandrillMessage(
    { from: 'a@b.test', to: 'c@d.test', subject: 's', html: 'h', text: 't' },
    { fromEmail: 'a@b.test', fromName: '', replyTo: '' }
  ) as any;
  assert.equal(message.headers, undefined);
  assert.equal(message.from_name, undefined);
});

// ---------------------------------------------------------------------------
// Response mapping — every Mandrill status
// ---------------------------------------------------------------------------

test('15. sent / queued / scheduled are accepted and carry the message id', () => {
  for (const status of ['sent', 'queued', 'scheduled'] as const) {
    const mapped = mapMandrillResponse([
      { email: 'a@b.test', status, _id: `id-${status}` },
    ]);
    assert.equal(mapped.error ?? null, null, status);
    assert.equal(mapped.data?.id, `id-${status}`);
    assert.equal(
      mapped.data?.status,
      status,
      'the precise status must be preserved, so queued is never reported as delivered'
    );
  }
});

test('16. rejected and invalid are failures, with the reason surfaced', () => {
  const rejected = mapMandrillResponse([
    { email: 'a@b.test', status: 'rejected', reject_reason: 'hard-bounce' },
  ]);
  assert.equal(rejected.data ?? null, null);
  assert.equal(rejected.error?.name, 'rejected');
  assert.match(rejected.error?.message ?? '', /rejected by Mailchimp Transactional/);
  assert.match(rejected.error?.message ?? '', /hard-bounce/);

  const invalid = mapMandrillResponse([
    { email: 'not-an-address', status: 'invalid', reject_reason: 'invalid-address' },
  ]);
  assert.equal(invalid.data ?? null, null);
  assert.equal(invalid.error?.name, 'invalid');
  assert.match(invalid.error?.message ?? '', /rejected as invalid/);
});

test('17. All five documented statuses are handled explicitly', () => {
  assert.deepEqual(
    [...MANDRILL_STATUSES],
    ['sent', 'queued', 'scheduled', 'rejected', 'invalid']
  );
  for (const status of MANDRILL_STATUSES) {
    const mapped = mapMandrillResponse([{ status, _id: 'x' }]);
    const handled = Boolean(mapped.data) !== Boolean(mapped.error);
    assert.ok(handled, `${status} must map to exactly one of data|error`);
    assert.doesNotMatch(
      mapped.error?.name ?? '',
      /unexpected_status/,
      `${status} must not fall through to the unexpected branch`
    );
  }
});

test('18. An authentication error is classified, not mistaken for success', () => {
  // The SDK RESOLVES with the AxiosError rather than throwing it.
  const authError = {
    isAxiosError: true,
    message: 'Request failed with status code 401',
    response: {
      status: 401,
      data: { status: 'error', code: -1, name: 'Invalid_Key', message: 'Invalid API key' },
    },
  };
  const mapped = mapMandrillResponse(authError);
  assert.equal(mapped.data ?? null, null, 'must NOT be treated as accepted');
  assert.equal(mapped.error?.statusCode, 401);
  assert.equal(mapped.error?.name, 'Invalid_Key');
  assert.equal(mapped.error?.message, 'Invalid API key');
});

test('19. Rate limiting and provider outages are distinguished', () => {
  const rateLimited = mapMandrillResponse({
    isAxiosError: true,
    response: { status: 429, data: {} },
  });
  assert.equal(rateLimited.error?.statusCode, 429);
  assert.match(rateLimited.error?.message ?? '', /rate limited/);

  const outage = mapMandrillResponse({
    isAxiosError: true,
    response: { status: 503, data: {} },
  });
  assert.equal(outage.error?.statusCode, 503);
  assert.match(outage.error?.message ?? '', /provider unavailable/);
});

test('20. Timeouts and network failures are reported as such', () => {
  const timeout = mapMandrillResponse({
    isAxiosError: true,
    code: 'ECONNABORTED',
    message: 'timeout of 15000ms exceeded',
  });
  assert.equal(timeout.data ?? null, null);
  assert.match(timeout.error?.message ?? '', /timed out \(ECONNABORTED\)/);

  const dns = mapMandrillResponse({
    isAxiosError: true,
    code: 'ENOTFOUND',
    message: 'getaddrinfo ENOTFOUND',
  });
  assert.match(dns.error?.message ?? '', /Network failure.*ENOTFOUND/);
});

test('21. Unexpected and empty responses are failures, not silent successes', () => {
  for (const weird of [null, undefined, 'ok', 42, true, {}, []]) {
    const mapped = mapMandrillResponse(weird);
    assert.equal(mapped.data ?? null, null, `${JSON.stringify(weird)} must not be accepted`);
    assert.ok(mapped.error?.message, 'an error message is always present');
  }
  assert.match(
    mapMandrillResponse([]).error?.message ?? '',
    /no recipient results/
  );
  assert.match(
    mapMandrillResponse([{ status: 'teleported' }]).error?.name ?? '',
    /unexpected_status/
  );
});

test('22. A rejecting SDK is still handled (defensive, since it should not throw)', async () => {
  const { client } = transactionalTransport(() => {
    throw new Error('socket hang up');
  });
  const result = await client.emails.send({
    from: 'a@b.test',
    to: 'c@d.test',
    subject: 's',
    html: 'h',
    text: 't',
  });
  assert.equal(result.data ?? null, null);
  assert.match(result.error?.message ?? '', /socket hang up/);
});

// ---------------------------------------------------------------------------
// End-to-end through the real notification service (transport mocked)
// ---------------------------------------------------------------------------

test('23. Admin notification submits successfully via Transactional', async () => {
  const { stub, client } = transactionalTransport(() => ACCEPTED);
  const service = new ContactFormNotificationService(() => client);

  const result = await service.sendAdminNotification(SAMPLE_SUBMISSION, TEST_CONFIG);

  assert.equal(result.sent, true);
  assert.equal(result.emailId, 'mandrill-id-1');
  assert.equal(stub.calls.length, 1, 'exactly one provider call');

  const message = stub.calls[0] as any;
  assert.deepEqual(message.to, [{ email: 'admin@digipowerx.test', type: 'to' }]);
  assert.equal(message.from_email, 'no-reply@digipowerx.test');
  assert.equal(message.subject, buildEmailSubject(SAMPLE_SUBMISSION));
  // The admin can reply straight to the enquirer.
  assert.deepEqual(message.headers, { 'Reply-To': 'jordan@vancecapital.test' });
});

test('24. The admin email carries every Contact Form field', async () => {
  const { stub, client } = transactionalTransport(() => ACCEPTED);
  const service = new ContactFormNotificationService(() => client);
  await service.sendAdminNotification(SAMPLE_SUBMISSION, TEST_CONFIG);

  const message = stub.calls[0] as any;
  for (const value of [
    'Jordan',
    'Vance',
    'Vance Capital',
    'Managing Partner',
    'jordan@vancecapital.test',
    'Please send the latest investor deck.',
  ]) {
    assert.ok(
      String(message.html).includes(value) || String(message.text).includes(value),
      `admin email must include "${value}"`
    );
  }
  assert.doesNotMatch(String(message.html), /\{\{[^}]+\}\}/, 'no unresolved placeholders');
});

test('25. Customer confirmation submits successfully via Transactional', async () => {
  const { stub, client } = transactionalTransport(() => ACCEPTED);
  const service = new ContactFormNotificationService(() => client);

  const result = await service.sendCustomerConfirmation(SAMPLE_SUBMISSION, TEST_CONFIG);

  assert.equal(result.sent, true);
  assert.equal(stub.calls.length, 1);

  const message = stub.calls[0] as any;
  // Addressed to the submitted work email, never to the admin.
  assert.deepEqual(message.to, [{ email: 'jordan@vancecapital.test', type: 'to' }]);
  assert.equal(message.subject, CUSTOMER_CONFIRMATION_SUBJECT);
  assert.deepEqual(message.headers, { 'Reply-To': 'ir@digipowerx.test' });
  assert.doesNotMatch(String(message.html), /\{\{[^}]+\}\}/);
});

test('26. Both channels dispatch independently and exactly once each', async () => {
  const { stub, client } = transactionalTransport(() => ACCEPTED);
  const service = new ContactFormNotificationService(() => client);

  const result = await service.sendSubmissionNotifications(
    SAMPLE_SUBMISSION,
    TEST_CONFIG
  );

  assert.equal(result.admin.sent, true);
  assert.equal(result.customer.sent, true);
  assert.equal(stub.calls.length, 2, 'one admin message and one customer message');

  const recipients = stub.calls
    .map((m: any) => m.to[0].email)
    .sort();
  assert.deepEqual(recipients, ['admin@digipowerx.test', 'jordan@vancecapital.test']);
});

test('27. A provider rejection is reported as a failed send', async () => {
  const { client } = transactionalTransport(() => [
    { email: 'x', status: 'rejected', reject_reason: 'unsigned' },
  ]);
  const service = new ContactFormNotificationService(() => client);

  const result = await service.sendAdminNotification(SAMPLE_SUBMISSION, TEST_CONFIG);
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'resend_error');
  assert.match(result.error ?? '', /rejected/);
});

test('28. An authentication failure never reports a successful send', async () => {
  const { client } = transactionalTransport(() => ({
    isAxiosError: true,
    response: {
      status: 401,
      data: { status: 'error', name: 'Invalid_Key', message: 'Invalid API key' },
    },
  }));
  const service = new ContactFormNotificationService(() => client);

  const result = await service.sendSubmissionNotifications(
    SAMPLE_SUBMISSION,
    TEST_CONFIG
  );
  assert.equal(result.admin.sent, false);
  assert.equal(result.customer.sent, false);
});

// ---------------------------------------------------------------------------
// Duplicate prevention
// ---------------------------------------------------------------------------

test('29. The per-channel dispatch guard suppresses a repeated send', async () => {
  const { stub, client } = transactionalTransport(() => ACCEPTED);
  const service = new ContactFormNotificationService(() => client);

  const first = await service.sendAdminNotification(SAMPLE_SUBMISSION, TEST_CONFIG);
  const second = await service.sendAdminNotification(SAMPLE_SUBMISSION, TEST_CONFIG);

  assert.equal(first.sent, true);
  assert.equal(second.sent, false);
  assert.equal(second.reason, 'duplicate_suppressed');
  assert.equal(stub.calls.length, 1, 'the provider was called only once');
});

test('30. A duplicate lifecycle event produces no second provider call', async () => {
  const { stub, client } = transactionalTransport(() => ACCEPTED);
  const service = new ContactFormNotificationService(() => client);

  // Simulates the draft + published afterCreate pair for one document.
  await service.sendSubmissionNotifications(SAMPLE_SUBMISSION, TEST_CONFIG);
  await service.sendSubmissionNotifications(SAMPLE_SUBMISSION, TEST_CONFIG);

  assert.equal(stub.calls.length, 2, 'still only one admin + one customer message');
});

test('31. The three lifecycle duplicate-prevention layers are intact', () => {
  const source = fs.readFileSync(
    path.resolve(
      process.cwd(),
      'src/api/contact-form/content-types/contact-form/lifecycles.ts'
    ),
    'utf8'
  );
  // 1. in-memory claim, 2. persisted core-store record, 3. first-row check.
  assert.match(source, /inFlightDocumentIds/);
  assert.match(source, /contact-form-notifications/);
  assert.match(source, /notified_/);
  assert.match(source, /isFirstRowForDocument/);
  // The lifecycle remains the single trigger: the controller stays stock.
  const controller = fs.readFileSync(
    path.resolve(process.cwd(), 'src/api/contact-form/controllers/contact-form.ts'),
    'utf8'
  );
  assert.match(controller, /createCoreController\('api::contact-form\.contact-form'\)/);
  assert.doesNotMatch(controller, /sendSubmissionNotifications/);
});

// ---------------------------------------------------------------------------
// Isolation from unrelated workflows and from secrets
// ---------------------------------------------------------------------------

test('32. No Resend delivery occurs when Transactional is the active transport', async () => {
  let resendCalls = 0;
  const resendClient: ResendEmailClient = {
    emails: {
      send: async () => {
        resendCalls += 1;
        return { data: { id: 'resend-should-not-be-used' } };
      },
    },
  };

  const stub = createMandrillStub(() => ACCEPTED);
  const client = withEnv(
    {
      CONTACT_EMAIL_PROVIDER: 'mailchimp_transactional',
      MAILCHIMP_TRANSACTIONAL_API_KEY: 'k',
      MAILCHIMP_TRANSACTIONAL_FROM_EMAIL: 'no-reply@digipowerx.test',
    },
    () =>
      createContactEmailClient('resend-key', {
        resendFactory: () => resendClient,
        factory: stubFactory(stub),
      })
  );

  const service = new ContactFormNotificationService(() => client);
  await service.sendSubmissionNotifications(SAMPLE_SUBMISSION, TEST_CONFIG);

  assert.equal(stub.calls.length, 2, 'both messages went via Transactional');
  assert.equal(resendCalls, 0, 'Resend must not be used at all');
});

test('33. The provider module touches no unrelated email workflow', () => {
  const source = fs.readFileSync(
    path.resolve(
      process.cwd(),
      'src/api/contact-form/services/providers/mailchimp-transactional.ts'
    ),
    'utf8'
  );
  // Marketing and Transactional are different products; never mix them.
  assert.doesNotMatch(source, /mailchimp_marketing/);
  assert.doesNotMatch(source, /MAILCHIMP_LIST_ID|MAILCHIMP_SERVER_PREFIX/);
  assert.doesNotMatch(source, /campaigns\.|lists\./);
  assert.doesNotMatch(source, /early-access|email-alert|press-release|sec-filing/i);
});

test('34. Neither the adapter nor its config can leak the API key', async () => {
  const { stub, client } = transactionalTransport(() => ACCEPTED);
  await client.emails.send({
    from: 'a@b.test',
    to: 'c@d.test',
    subject: 's',
    html: 'h',
    text: 't',
  });

  // The key is never placed into the outgoing message body.
  const serialised = JSON.stringify(stub.calls);
  assert.doesNotMatch(serialised, /test-transactional-key/);

  // Nor into any error surfaced to a caller.
  const mapped = mapMandrillResponse({
    isAxiosError: true,
    response: { status: 401, data: { name: 'Invalid_Key', message: 'Invalid API key' } },
  });
  assert.doesNotMatch(JSON.stringify(mapped), /test-transactional-key/);
});

test('35. Resend configuration and dependency are retained for rollback', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  );
  assert.ok(pkg.dependencies.resend);

  const envExample = fs.readFileSync(
    path.resolve(process.cwd(), '.env.example'),
    'utf8'
  );
  assert.match(envExample, /RESEND_API_KEY=/, 'Resend config must remain documented');
  assert.match(envExample, /CONTACT_EMAIL_PROVIDER=/, 'the provider switch must stay documented');

  // The four MAILCHIMP_TRANSACTIONAL_* placeholders were intentionally removed
  // from .env.example while Transactional remains preparation-only. They are
  // therefore not required here. What IS required: if any of them is present,
  // it must be an empty placeholder, so a real key can never ship in the
  // example file.
  for (const line of envExample.split(/\r?\n/)) {
    if (/^MAILCHIMP_TRANSACTIONAL_[A-Z_]+=/.test(line)) {
      assert.match(
        line,
        /=$/,
        `${line.split('=')[0]} must stay an empty placeholder in .env.example`
      );
    }
  }
});
