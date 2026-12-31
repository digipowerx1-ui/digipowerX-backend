import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context, Next } from 'koa';
import type { Core } from '@strapi/strapi';
import type {} from '../types/generated/contentTypes';
import {
  CUSTOMER_CONFIRMATION_SUBJECT,
  ContactFormNotificationService,
  buildEmailSubject,
  contactFormNotificationService,
  buildMailtoHref,
  buildTelHref,
  escapeHtml,
  loadAdminNotificationTemplate,
  loadCustomerConfirmationTemplate,
  renderAdminNotificationTemplate,
  renderCustomerConfirmationTemplate,
  resolveAdminNotificationTemplatePath,
  resolveCustomerConfirmationTemplatePath,
  sanitizeLogText,
  validateTrustedUrl,
  type ResendEmailSendPayload,
} from '../src/api/contact-form/services/contact-form-notification';
import contactFormControllerFactory from '../src/api/contact-form/controllers/contact-form';
import contactFormLifecycles, {
  resolveSubmissionSource,
} from '../src/api/contact-form/content-types/contact-form/lifecycles';
import contactFormSchema from '../src/api/contact-form/content-types/contact-form/schema.json';
import { careerNotificationService } from '../src/services/careerNotification';
import { mailchimpService } from '../src/services/mailchimp';

interface ContactFormApiResponse {
  data: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

interface MockContextOptions {
  body?: unknown;
  query?: Record<string, unknown>;
  params?: Record<string, unknown>;
}

const SAMPLE_SUBMISSION = {
  firstName: 'Alex',
  lastName: 'Mercer',
  companyName: 'Acme Infrastructure',
  workEmail: 'alex.mercer@example.com',
  title: 'VP of Engineering',
  phoneNumber: '+1 (555) 010-1999',
  message: 'Interested in colocation capacity.\nPlease reach out this week.',
  createdAt: '2026-12-31T10:15:30.000Z',
};

const TEST_CONFIG = {
  apiKey: 're_test_dummy_key_not_real',
  to: 'internal-admin-secret@example.test',
  from: 'DIGIPOWERX <notifications@example.test>',
  websiteUrl: 'https://www.digipowerx.com',
  assetBaseUrl: 'https://assets.digipowerx.com/email',
  privacyPolicyUrl: 'https://www.digipowerx.com/privacy-policy',
  investorRelationsUrl: 'https://www.digipowerx.com/investor-relations',
  companyName: 'DigiPowerX Inc.',
  companyMailingAddress: '100 SE 2nd Street, Miami, FL 33131',
};

/**
 * The exact Cloudinary assets supplied for the customer confirmation's contact
 * block. These must never be rewritten, resized in the URL, or regenerated.
 */
const CLOUDINARY_CONTACT_ICONS = [
  'https://res.cloudinary.com/dntahkr0a/image/upload/v1798699287/icon-mail_qmp65u.png',
  'https://res.cloudinary.com/dntahkr0a/image/upload/v1798699288/icon-phone_wx03ju.png',
  'https://res.cloudinary.com/dntahkr0a/image/upload/v1798699287/icon-location_iy9mw6.png',
] as const;

const noopNext: Next = async () => {};

function createMockKoaContext(options: MockContextOptions): Context {
  const ctx = {
    query: options.query ?? {},
    params: options.params ?? {},
    request: {
      body: options.body ?? {},
    },
    status: 200,
    state: {},
    headers: {},
  };

  return ctx as unknown as Context;
}

function withMockedGlobalStrapi<T>(
  mockStrapi: Core.Strapi,
  fn: () => Promise<T>
): Promise<T> {
  const globalWithStrapi = globalThis as { strapi?: Core.Strapi };
  const prevStrapi = globalWithStrapi.strapi;
  globalWithStrapi.strapi = mockStrapi;

  return fn().finally(() => {
    globalWithStrapi.strapi = prevStrapi;
  });
}

/**
 * Document ids must be unique for the whole process: the notification service and
 * the lifecycle both keep per-document dedup caches at module scope, exactly as
 * they do inside a long-running Strapi instance.
 */
let documentCounter = 0;

function createMockStrapiForContactForm(options: {
  notificationService: ContactFormNotificationService;
  shouldFailValidation?: boolean;
  savedOverrides?: Record<string, unknown>;
  requestUrl?: string;
  /** Shared store contents, so a simulated restart can keep persisted state. */
  storeBacking?: Map<string, unknown>;
  /** Simulates a Strapi instance with no usable core store. */
  disableStore?: boolean;
}) {
  const savedRecords: Array<Record<string, unknown>> = [];
  const updatedRecords: Array<{ id: string; data: Record<string, unknown> }> = [];
  /** Every physical row Strapi would hold, drafts and published clones alike. */
  const rows: Array<Record<string, unknown>> = [];
  /** Stands in for Strapi's persistent core store (plugin_core_store_settings). */
  const storeBacking = options.storeBacking ?? new Map<string, unknown>();

  const coreContactService = {
    async create(params: { data: Record<string, unknown> }) {
      documentCounter += 1;
      const record = {
        id: documentCounter * 100,
        documentId: `doc_${documentCounter}`,
        ...params.data,
        createdAt: '2026-12-31T10:15:30.000Z',
        updatedAt: '2026-12-31T10:15:30.000Z',
        publishedAt: '2026-12-31T10:15:30.000Z',
        ...options.savedOverrides,
      };
      savedRecords.push(record);
      rows.push(record);
      return record;
    },
    async update(documentId: string, params: { data: Record<string, unknown> }) {
      updatedRecords.push({ id: documentId, data: params.data });
      return {
        id: 1,
        documentId,
        ...SAMPLE_SUBMISSION,
        ...params.data,
        updatedAt: '2026-12-31T11:00:00.000Z',
        publishedAt: '2026-12-31T11:00:00.000Z',
      };
    },
  };

  const mockStrapi = {
    contentType(uid: string) {
      assert.equal(uid, 'api::contact-form.contact-form');
      return {
        uid,
        ...contactFormSchema,
        attributes: contactFormSchema.attributes,
      };
    },
    service(uid: string) {
      if (uid === 'api::contact-form.contact-form') {
        return coreContactService;
      }
      if (uid === 'api::contact-form.contact-form-notification') {
        return options.notificationService;
      }
      return undefined;
    },
    db: {
      query(uid: string) {
        assert.equal(uid, 'api::contact-form.contact-form');
        return {
          async count({ where }: { where: Record<string, any> }) {
            const excludedId = where?.id?.$ne;
            return rows.filter(
              (row) =>
                row.documentId === where?.documentId &&
                (excludedId === undefined || row.id !== excludedId)
            ).length;
          },
        };
      },
    },
    requestContext: {
      get() {
        return {
          request: { url: options.requestUrl ?? '/api/contact-forms' },
        };
      },
    },
    ...(options.disableStore
      ? {}
      : {
          store({ type, name }: { type: string; name: string }) {
            assert.equal(type, 'core');
            assert.equal(name, 'contact-form-notifications');
            return {
              async get({ key }: { key: string }) {
                return storeBacking.has(key) ? storeBacking.get(key) : null;
              },
              async set({ key, value }: { key: string; value: unknown }) {
                storeBacking.set(key, value);
              },
            };
          },
        }),
    contentAPI: {
      validate: {
        async query() {},
        async input() {
          if (options.shouldFailValidation) {
            const err = new Error('Validation failed');
            err.name = 'ValidationError';
            throw err;
          }
        },
      },
      sanitize: {
        async query(query: Record<string, unknown> | undefined) {
          return query ?? {};
        },
        async input(data: Record<string, unknown>) {
          return { ...data };
        },
        async output(data: Record<string, unknown>) {
          return { ...data };
        },
      },
    },
  } as unknown as Core.Strapi;

  /** Simulates Strapi v5 publishing a draft: a second row, same documentId. */
  function addPublishedCloneRow(documentId: string) {
    documentCounter += 1;
    const clone = {
      ...(rows.find((row) => row.documentId === documentId) ?? {}),
      id: documentCounter * 100 + 1,
      documentId,
      publishedAt: '2026-12-31T10:20:00.000Z',
    };
    rows.push(clone);
    return clone;
  }

  return {
    mockStrapi,
    savedRecords,
    updatedRecords,
    rows,
    addPublishedCloneRow,
    storeBacking,
  };
}

type ResendEnvSnapshot = Record<string, string | undefined>;

/**
 * Importing @strapi/strapi loads the developer's real .env, so tests that rely
 * on Resend configuration must set and restore it explicitly.
 */
function captureResendEnv(): ResendEnvSnapshot {
  return {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    CONTACT_NOTIFICATION_EMAIL: process.env.CONTACT_NOTIFICATION_EMAIL,
    CONTACT_EMAIL_FROM: process.env.CONTACT_EMAIL_FROM,
  };
}

function applyTestResendEnv(): void {
  process.env.RESEND_API_KEY = TEST_CONFIG.apiKey;
  process.env.CONTACT_NOTIFICATION_EMAIL = TEST_CONFIG.to;
  process.env.CONTACT_EMAIL_FROM = TEST_CONFIG.from;
}

function restoreResendEnv(snapshot: ResendEnvSnapshot): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

/** Invokes the real content-type lifecycle exactly as the database layer would. */
async function runAfterCreate(row: Record<string, unknown>): Promise<void> {
  await contactFormLifecycles.afterCreate({ result: row });
}

/**
 * End-to-end local path: the core controller persists the entry, then Strapi's
 * `afterCreate` lifecycle dispatches the notifications.
 */
async function submitThroughApi(
  controller: { create: (ctx: Context, next: Next) => unknown },
  ctx: Context,
  harness: { savedRecords: Array<Record<string, unknown>> }
): Promise<ContactFormApiResponse> {
  const response = (await controller.create(ctx, noopNext)) as ContactFormApiResponse;
  const persisted = harness.savedRecords[harness.savedRecords.length - 1];
  if (persisted) {
    await runAfterCreate(persisted);
  }
  return response;
}

test('1. Both admin and customer HTML templates load regardless of working directory and preserve supplied designs', () => {
  const originalCwd = process.cwd();
  try {
    process.chdir(os.tmpdir());

    const adminPath = resolveAdminNotificationTemplatePath();
    assert.ok(
      adminPath.endsWith(path.join('email-templates', 'contact-form', 'admin-notification.html'))
    );
    const adminTemplate = loadAdminNotificationTemplate();
    assert.match(adminTemplate, /xmlns:v="urn:schemas-microsoft-com:vml"/);
    assert.match(adminTemplate, /<!--\[if mso\]>/);
    assert.match(adminTemplate, /bgcolor="#151515"/);
    assert.match(adminTemplate, /#F5C518/);
    assert.match(adminTemplate, /Digi%20new%20color%20logo\.0e8bd4ce\.png/);
    assert.match(adminTemplate, /hero-contact_ex54tu\.png/);
    assert.match(
      adminTemplate,
      /https:\/\/res\.cloudinary\.com\/dntahkr0a\/image\/upload\/v1798698407\/icon-check_vnrl7z\.png/
    );
    assert.match(adminTemplate, /The sender gets their own confirmation/);

    const customerPath = resolveCustomerConfirmationTemplatePath();
    assert.ok(
      customerPath.endsWith(
        path.join('email-templates', 'contact-form', 'customer-confirmation.html')
      )
    );
    const customerTemplate = loadCustomerConfirmationTemplate();
    assert.match(customerTemplate, /xmlns:v="urn:schemas-microsoft-com:vml"/);
    assert.match(customerTemplate, /<!--\[if mso\]>/);
    assert.match(customerTemplate, /bgcolor="#151515"/);
    assert.match(customerTemplate, /#F5C518/);
    assert.match(customerTemplate, /Thank you for contacting DigiPowerX/);
    assert.match(
      customerTemplate,
      /https:\/\/res\.cloudinary\.com\/dntahkr0a\/image\/upload\/v1798698407\/icon-check_vnrl7z\.png/
    );
    assert.match(customerTemplate, /social-x_plxkqo\.png/);
    assert.match(customerTemplate, /social-linkedin_rgvuhl\.png/);
    assert.match(customerTemplate, /social-facebook_uzc2zl\.png/);
    assert.match(customerTemplate, /social-instagram_lyafxg\.png/);
    assert.match(customerTemplate, /social-youtube_vrvzfb\.png/);
    assert.match(customerTemplate, /ir@digipowerx\.com/);
    assert.match(customerTemplate, /888-474-9222/);
    assert.match(customerTemplate, /Miami, Florida, USA/);
  } finally {
    process.chdir(originalCwd);
  }
});

test('2. Sends admin notification with rendered HTML template, expected placeholders, subject, recipient, sender, and replyTo', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const service = new ContactFormNotificationService(() => ({
    emails: {
      async send(payload) {
        sentPayloads.push(payload);
        return { data: { id: 'email_admin_123' }, error: null };
      },
    },
  }));

  const result = await service.sendAdminNotification(SAMPLE_SUBMISSION, TEST_CONFIG);

  assert.equal(result.sent, true);
  assert.equal(result.emailId, 'email_admin_123');
  assert.equal(sentPayloads.length, 1);

  const payload = sentPayloads[0];
  assert.equal(payload.to, TEST_CONFIG.to);
  assert.equal(payload.from, TEST_CONFIG.from);
  assert.equal(payload.replyTo, SAMPLE_SUBMISSION.workEmail);
  assert.equal(payload.subject, 'New contact enquiry from Alex Mercer');

  assert.doesNotMatch(payload.html, /\{\{[^}]+\}\}/);
  assert.doesNotMatch(payload.html, /<!-- BEGIN optional:phone -->/);
  assert.doesNotMatch(payload.html, /<!-- END optional:phone -->/);

  assert.match(payload.html, /<title>New contact enquiry from Alex Mercer<\/title>/);
  assert.match(payload.html, /Acme Infrastructure sent a message through the contact form\./);
  assert.match(payload.html, /Received 2026-12-31 10:15:30 UTC/);
  assert.match(payload.html, /Alex/);
  assert.match(payload.html, /Mercer/);
  assert.match(payload.html, /Acme Infrastructure/);
  assert.match(payload.html, /alex\.mercer@example\.com/);
  assert.match(payload.html, /\+1 \(555\) 010-1999/);
  assert.match(payload.html, /VP of Engineering/);
  assert.match(
    payload.html,
    /Interested in colocation capacity\.<br \/>Please reach out this week\./
  );
  assert.match(
    payload.html,
    /href="mailto:alex\.mercer@example\.com\?subject=Your%20DigiPowerX%20enquiry"/
  );
  assert.match(payload.html, /Reply to Alex/);
  assert.match(payload.html, /href="tel:\+15550101999"/);
  assert.match(payload.html, /Call \+1 \(555\) 010-1999/);
  assert.match(payload.html, /href="https:\/\/www\.digipowerx\.com"/);
  assert.match(
    payload.html,
    /src="https:\/\/res\.cloudinary\.com\/dntahkr0a\/image\/upload\/v1798698407\/icon-check_vnrl7z\.png"/
  );
  assert.match(payload.html, /href="https:\/\/www\.digipowerx\.com\/privacy-policy"/);
  assert.match(payload.html, /DigiPowerX Inc\.<br>100 SE 2nd Street, Miami, FL 33131/);
  assert.match(payload.text, /New contact enquiry from Alex Mercer/);
});

test('3. Sends customer confirmation with rendered customer template, omits admin email, and honors configured replyTo', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const service = new ContactFormNotificationService(() => ({
    emails: {
      async send(payload) {
        sentPayloads.push(payload);
        return { data: { id: `email_cust_${sentPayloads.length}` }, error: null };
      },
    },
  }));

  // Importing @strapi/strapi loads the developer's real .env into process.env,
  // so the "no reply-to configured" case must clear these explicitly to stay
  // deterministic on every machine.
  const origAssetEnv = process.env.CONTACT_EMAIL_ASSET_BASE_URL;
  const origCustomerReplyTo = process.env.CONTACT_CUSTOMER_REPLY_TO;
  const origReplyToEmail = process.env.CONTACT_REPLY_TO_EMAIL;
  process.env.CONTACT_EMAIL_ASSET_BASE_URL = 'https://cdn.digipowerx.com/email-assets';
  delete process.env.CONTACT_CUSTOMER_REPLY_TO;
  delete process.env.CONTACT_REPLY_TO_EMAIL;

  try {
    const result = await service.sendCustomerConfirmation(SAMPLE_SUBMISSION, {
      apiKey: TEST_CONFIG.apiKey,
      to: TEST_CONFIG.to,
      from: TEST_CONFIG.from,
      websiteUrl: TEST_CONFIG.websiteUrl,
      companyName: TEST_CONFIG.companyName,
      companyMailingAddress: TEST_CONFIG.companyMailingAddress,
    });

    assert.equal(result.sent, true);
    assert.equal(result.emailId, 'email_cust_1');
    assert.equal(sentPayloads.length, 1);

    const payload = sentPayloads[0];
    assert.equal(payload.to, SAMPLE_SUBMISSION.workEmail);
    assert.equal(payload.from, TEST_CONFIG.from);
    assert.equal(payload.replyTo, undefined);
    assert.equal(payload.subject, CUSTOMER_CONFIRMATION_SUBJECT);

    assert.doesNotMatch(payload.html, /\{\{[^}]+\}\}/);
    assert.ok(!payload.html.includes(TEST_CONFIG.to));
    assert.ok(!payload.text.includes(TEST_CONFIG.to));
    assert.doesNotMatch(payload.html, /Contact form details/);
    assert.match(payload.html, /Hi Alex,/);
    assert.match(
      payload.html,
      /Thank you for contacting DigiPowerX\. We have successfully received your message/
    );
    assert.match(payload.html, /href="https:\/\/www\.digipowerx\.com"/);
    // The email/phone/location icons are the supplied Cloudinary assets; the
    // earlier `{{asset_base_url}}/icon-*.png` references returned HTTP 404.
    for (const url of CLOUDINARY_CONTACT_ICONS) {
      assert.ok(payload.html.includes(`src="${url}"`), `missing icon ${url}`);
    }
    assert.doesNotMatch(payload.html, /\{\{asset_base_url\}\}/);
    assert.match(payload.html, /href="https:\/\/x\.com\/DigipowerX"/);
    assert.match(payload.html, /href="https:\/\/www\.linkedin\.com\/company\/digi-power-x\/"/);
    assert.match(payload.html, /href="https:\/\/www\.digipowerx\.com\/investor-relations"/);
    assert.match(payload.html, /href="https:\/\/www\.digipowerx\.com\/privacy-policy"/);
    assert.match(payload.html, /DigiPowerX Inc\.<br>100 SE 2nd Street, Miami, FL 33131/);

    const resultWithReplyTo = await service.sendCustomerConfirmation(SAMPLE_SUBMISSION, {
      ...TEST_CONFIG,
      customerReplyTo: 'support@digipowerx.com',
    });
    assert.equal(resultWithReplyTo.sent, true);
    assert.equal(sentPayloads[1].replyTo, 'support@digipowerx.com');
  } finally {
    if (origAssetEnv === undefined) {
      delete process.env.CONTACT_EMAIL_ASSET_BASE_URL;
    } else {
      process.env.CONTACT_EMAIL_ASSET_BASE_URL = origAssetEnv;
    }
    if (origCustomerReplyTo === undefined) {
      delete process.env.CONTACT_CUSTOMER_REPLY_TO;
    } else {
      process.env.CONTACT_CUSTOMER_REPLY_TO = origCustomerReplyTo;
    }
    if (origReplyToEmail === undefined) {
      delete process.env.CONTACT_REPLY_TO_EMAIL;
    } else {
      process.env.CONTACT_REPLY_TO_EMAIL = origReplyToEmail;
    }
  }
});

test('4. Empty optional fields render safe fallbacks in both templates and handle unconfigured footer gracefully', () => {
  const service = new ContactFormNotificationService();
  const adminHtml = service.buildEmailHtml(
    {
      firstName: 'Jordan',
      lastName: 'Lee',
      workEmail: 'jordan.lee@example.com',
      companyName: '',
      title: null,
      phoneNumber: undefined,
      message: '',
      createdAt: null,
    },
    {
      websiteUrl: 'https://digipowerx.com',
      assetBaseUrl: 'https://cdn.digipowerx.com/assets',
      companyName: '',
      companyMailingAddress: '',
    }
  );

  assert.doesNotMatch(adminHtml, /\{\{[^}]+\}\}/);
  assert.doesNotMatch(adminHtml, /\bundefined\b|\bnull\b/);
  assert.doesNotMatch(adminHtml, /href="tel:/);
  assert.doesNotMatch(adminHtml, /Call /);
  assert.match(adminHtml, /Received —/);
  assert.match(adminHtml, /Jordan Lee from — has submitted the contact form/);
  assert.match(adminHtml, /Reply to Jordan/);
  assert.doesNotMatch(adminHtml, /<br>\{\{company_mailing_address\}\}/);

  const customerHtml = service.buildCustomerConfirmationHtml(
    {
      firstName: '',
      workEmail: 'jordan.lee@example.com',
    },
    {
      websiteUrl: 'https://digipowerx.com',
      companyName: 'DigiPowerX',
      companyMailingAddress: '',
    }
  );
  assert.doesNotMatch(customerHtml, /\{\{[^}]+\}\}/);
  assert.match(customerHtml, /Hi there,/);
  assert.match(customerHtml, />DigiPowerX<\/p>/);
  assert.doesNotMatch(customerHtml, /DigiPowerX<br>/);
});

test('5. Escapes HTML, prevents script/attribute injection, and prevents secondary template expansion across both templates', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const service = new ContactFormNotificationService(() => ({
    emails: {
      async send(payload) {
        sentPayloads.push(payload);
        return { data: { id: 'email_xss' }, error: null };
      },
    },
  }));

  const maliciousSubmission = {
    firstName: '<script>alert("fn")</script>',
    lastName: '<img src=x onerror=alert(1)>',
    companyName: '" onmouseover="alert(2)"',
    workEmail: 'javascript:alert(3)',
    title: "Lead & 'Architect'",
    phoneNumber: '<b>12345</b>',
    message: '<svg onload=alert(4)>\nLine 2 & "quotes" {{contact_email}} $& $$',
    createdAt: '2026-12-31T10:15:30.000Z',
  };

  const dualResult = await service.sendSubmissionNotifications(
    maliciousSubmission,
    TEST_CONFIG
  );

  assert.equal(dualResult.admin.sent, true);
  assert.equal(dualResult.customer.sent, false);
  assert.equal(dualResult.customer.reason, 'invalid_customer_email');
  assert.equal(sentPayloads.length, 1);

  const adminPayload = sentPayloads[0];
  assert.equal(adminPayload.replyTo, undefined);
  assert.doesNotMatch(adminPayload.html, /<script>/i);
  assert.doesNotMatch(adminPayload.html, /<img src=x/i);
  assert.doesNotMatch(adminPayload.html, /<svg/i);
  assert.doesNotMatch(adminPayload.html, /href="mailto:/i);
  assert.doesNotMatch(adminPayload.html, /href="tel:/i);
  assert.ok(adminPayload.html.includes(escapeHtml('<script>alert("fn")</script>')));
  assert.ok(adminPayload.html.includes('&quot; onmouseover=&quot;alert(2)&quot;'));
  assert.ok(adminPayload.html.includes('Lead &amp; &#39;Architect&#39;'));
  assert.ok(
    adminPayload.html.includes(
      '&lt;svg onload=alert(4)&gt;<br />Line 2 &amp; &quot;quotes&quot; {{contact_email}} $&amp; $$'
    )
  );

  const customerHtml = service.buildCustomerConfirmationHtml(
    {
      firstName: '<script>alert("xss")</script> {{website_url}} $&',
      workEmail: 'safe@example.com',
    },
    TEST_CONFIG
  );
  assert.doesNotMatch(customerHtml, /<script>/i);
  assert.ok(
    customerHtml.includes(
      'Hi &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; {{website_url}} $&amp;,'
    )
  );
});

test('6. Attribute validators enforce safe mailto, tel, and trusted HTTPS URLs and reject unknown placeholders', () => {
  assert.equal(
    buildMailtoHref('alex+sales@example.com'),
    'mailto:alex%2Bsales@example.com?subject=Your%20DigiPowerX%20enquiry'
  );
  assert.equal(buildMailtoHref('attacker@example.com?bcc=evil@test.com'), null);
  assert.equal(buildMailtoHref('javascript:alert(1)'), null);

  assert.equal(buildTelHref('+1 (555) 010-1999'), 'tel:+15550101999');
  assert.equal(buildTelHref('555-010-1999'), 'tel:5550101999');
  assert.equal(buildTelHref('javascript:alert(1)'), null);
  assert.equal(buildTelHref('<b>12345</b>'), null);

  assert.equal(
    validateTrustedUrl('https://cdn.digipowerx.com/email/', { stripTrailingSlash: true }),
    'https://cdn.digipowerx.com/email'
  );
  assert.equal(validateTrustedUrl('http://digipowerx.com'), null);
  assert.equal(validateTrustedUrl('javascript:alert(1)'), null);
  assert.equal(validateTrustedUrl('https://user:pass@digipowerx.com'), null);
  assert.equal(validateTrustedUrl('https://localhost/assets'), null);
  assert.equal(validateTrustedUrl('https://digipowerx.com\n/bad'), null);

  const service = new ContactFormNotificationService();
  assert.throws(
    () =>
      service.buildEmailHtml(SAMPLE_SUBMISSION, {
        assetBaseUrl: 'http://insecure.example.com/assets',
      }),
    /Invalid or untrusted URL configuration/
  );
  assert.throws(
    () =>
      service.buildCustomerConfirmationHtml(SAMPLE_SUBMISSION, {
        websiteUrl: 'javascript:alert(1)',
      }),
    /Invalid or untrusted URL configuration/
  );
  assert.equal(
    renderAdminNotificationTemplate('<img src="{{asset_base_url}}/icon-check.png">', SAMPLE_SUBMISSION, {
      assetBaseUrl: TEST_CONFIG.assetBaseUrl,
    }),
    '<img src="https://assets.digipowerx.com/email/icon-check.png">'
  );
  assert.throws(
    () =>
      renderAdminNotificationTemplate('<div>{{unexpected_token}}</div>', SAMPLE_SUBMISSION),
    /Unresolved template placeholder: \{\{unexpected_token\}\}/
  );
  assert.throws(
    () =>
      renderCustomerConfirmationTemplate(
        '<div>{{unexpected_customer_token}}</div>',
        SAMPLE_SUBMISSION
      ),
    /Unresolved template placeholder: \{\{unexpected_customer_token\}\}/
  );

  assert.equal(
    buildEmailSubject({ firstName: 'Alex\r\nBcc: evil@test.com', lastName: 'Mercer' }),
    'New contact enquiry from Alex Bcc: evil@test.com Mercer'
  );
});

test('7. Independent reliability: admin failure does not block customer confirmation, customer failure does not block admin, and both failing leaves enquiry saved', async () => {
  const originalConsoleError = console.error;
  const loggedErrors: string[] = [];
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(' '));
  };

  const origEnv = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    CONTACT_NOTIFICATION_EMAIL: process.env.CONTACT_NOTIFICATION_EMAIL,
    CONTACT_EMAIL_FROM: process.env.CONTACT_EMAIL_FROM,
  };
  process.env.RESEND_API_KEY = TEST_CONFIG.apiKey;
  process.env.CONTACT_NOTIFICATION_EMAIL = TEST_CONFIG.to;
  process.env.CONTACT_EMAIL_FROM = TEST_CONFIG.from;

  try {
    // Mode A: Admin fails (Resend error), customer succeeds.
    {
      const sentPayloads: ResendEmailSendPayload[] = [];
      const notificationService = new ContactFormNotificationService(() => ({
        emails: {
          async send(payload) {
            sentPayloads.push(payload);
            if (payload.to === TEST_CONFIG.to) {
              return {
                data: null,
                error: { message: 'Admin mailbox error', name: 'api_error', statusCode: 500 },
              };
            }
            return { data: { id: 'cust_ok_1' }, error: null };
          },
        },
      }));

      const harness = createMockStrapiForContactForm({ notificationService });
      const { mockStrapi, savedRecords } = harness;
      const controller = contactFormControllerFactory({ strapi: mockStrapi });

      await withMockedGlobalStrapi(mockStrapi, async () => {
        const ctx = createMockKoaContext({ body: { data: SAMPLE_SUBMISSION } });
        const response = await submitThroughApi(controller, ctx, harness);
        assert.equal(ctx.status, 201);
        assert.equal(savedRecords.length, 1);
        assert.equal(response.data.workEmail, SAMPLE_SUBMISSION.workEmail);
        assert.equal(sentPayloads.length, 2);
        assert.ok(sentPayloads.some((p) => p.to === SAMPLE_SUBMISSION.workEmail));
      });
    }

    // Mode B: Customer fails (thrown exception), admin succeeds.
    {
      const sentPayloads: ResendEmailSendPayload[] = [];
      const notificationService = new ContactFormNotificationService(() => ({
        emails: {
          async send(payload) {
            sentPayloads.push(payload);
            if (payload.to === SAMPLE_SUBMISSION.workEmail) {
              throw new Error('Customer network timeout');
            }
            return { data: { id: 'admin_ok_1' }, error: null };
          },
        },
      }));

      const harness = createMockStrapiForContactForm({ notificationService });
      const { mockStrapi, savedRecords } = harness;
      const controller = contactFormControllerFactory({ strapi: mockStrapi });

      await withMockedGlobalStrapi(mockStrapi, async () => {
        const ctx = createMockKoaContext({ body: { data: SAMPLE_SUBMISSION } });
        const response = await submitThroughApi(controller, ctx, harness);
        assert.equal(ctx.status, 201);
        assert.equal(savedRecords.length, 1);
        assert.equal(response.data.firstName, SAMPLE_SUBMISSION.firstName);
        assert.equal(sentPayloads.length, 2);
        assert.ok(sentPayloads.some((p) => p.to === TEST_CONFIG.to));
      });
    }

    // Mode C: Both fail, enquiry remains saved and logs never leak API key or raw user input.
    {
      const notificationService = new ContactFormNotificationService(() => ({
        emails: {
          async send() {
            throw new Error('Resend unreachable');
          },
        },
      }));

      const harness = createMockStrapiForContactForm({ notificationService });
      const { mockStrapi, savedRecords } = harness;
      const controller = contactFormControllerFactory({ strapi: mockStrapi });

      await withMockedGlobalStrapi(mockStrapi, async () => {
        const ctx = createMockKoaContext({ body: { data: SAMPLE_SUBMISSION } });
        const response = await submitThroughApi(controller, ctx, harness);
        assert.equal(ctx.status, 201);
        assert.equal(savedRecords.length, 1);
        assert.equal(response.data.workEmail, SAMPLE_SUBMISSION.workEmail);
      });
    }

    assert.ok(loggedErrors.length > 0);
    for (const line of loggedErrors) {
      assert.ok(!line.includes(TEST_CONFIG.apiKey));
      assert.ok(!line.includes(SAMPLE_SUBMISSION.workEmail));
      assert.ok(!line.includes(SAMPLE_SUBMISSION.message));
    }
  } finally {
    console.error = originalConsoleError;
    process.env.RESEND_API_KEY = origEnv.RESEND_API_KEY;
    process.env.CONTACT_NOTIFICATION_EMAIL = origEnv.CONTACT_NOTIFICATION_EMAIL;
    process.env.CONTACT_EMAIL_FROM = origEnv.CONTACT_EMAIL_FROM;
  }
});

test('8. Failed Contact-Form validation does not save or trigger either email', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const notificationService = new ContactFormNotificationService(() => ({
    emails: {
      async send(payload) {
        sentPayloads.push(payload);
        return { data: { id: 'should_not_send' }, error: null };
      },
    },
  }));

  const { mockStrapi, savedRecords } = createMockStrapiForContactForm({
    notificationService,
    shouldFailValidation: true,
  });

  const controller = contactFormControllerFactory({ strapi: mockStrapi });

  await withMockedGlobalStrapi(mockStrapi, async () => {
    await assert.rejects(
      async () => {
        await controller.create(
          createMockKoaContext({
            body: { data: SAMPLE_SUBMISSION },
          }),
          noopNext
        );
      },
      /Validation failed/
    );

    await assert.rejects(
      async () => {
        await controller.create(
          createMockKoaContext({
            body: {},
          }),
          noopNext
        );
      },
      /Missing "data" payload/
    );

    assert.equal(savedRecords.length, 0);
    assert.equal(sentPayloads.length, 0);
  });
});

test('9. Missing Resend configuration is handled safely without crashing or calling Resend', async () => {
  let clientCreated = false;
  const originalConsoleError = console.error;
  const loggedErrors: string[] = [];
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(' '));
  };

  const origEnv = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    CONTACT_NOTIFICATION_EMAIL: process.env.CONTACT_NOTIFICATION_EMAIL,
    CONTACT_EMAIL_FROM: process.env.CONTACT_EMAIL_FROM,
  };
  delete process.env.RESEND_API_KEY;
  delete process.env.CONTACT_NOTIFICATION_EMAIL;
  delete process.env.CONTACT_EMAIL_FROM;

  try {
    const notificationService = new ContactFormNotificationService(() => {
      clientCreated = true;
      throw new Error('Should not initialize Resend client when config is missing');
    });

    const dualResult = await notificationService.sendSubmissionNotifications(SAMPLE_SUBMISSION);
    assert.equal(dualResult.admin.sent, false);
    assert.equal(dualResult.admin.reason, 'missing_configuration');
    assert.equal(dualResult.customer.sent, false);
    assert.equal(dualResult.customer.reason, 'missing_configuration');
    assert.equal(clientCreated, false);
    assert.ok(
      loggedErrors.some(
        (msg) =>
          msg.includes('RESEND_API_KEY') &&
          msg.includes('CONTACT_NOTIFICATION_EMAIL') &&
          msg.includes('CONTACT_EMAIL_FROM')
      )
    );

    const harness = createMockStrapiForContactForm({ notificationService });
    const { mockStrapi, savedRecords } = harness;
    const controller = contactFormControllerFactory({ strapi: mockStrapi });

    await withMockedGlobalStrapi(mockStrapi, async () => {
      const ctx = createMockKoaContext({
        body: { data: SAMPLE_SUBMISSION },
      });
      const response = await submitThroughApi(controller, ctx, harness);
      assert.equal(ctx.status, 201);
      assert.equal(savedRecords.length, 1);
      assert.equal(response.data.firstName, SAMPLE_SUBMISSION.firstName);
    });
  } finally {
    console.error = originalConsoleError;
    process.env.RESEND_API_KEY = origEnv.RESEND_API_KEY;
    process.env.CONTACT_NOTIFICATION_EMAIL = origEnv.CONTACT_NOTIFICATION_EMAIL;
    process.env.CONTACT_EMAIL_FROM = origEnv.CONTACT_EMAIL_FROM;
  }
});

test('10. Single submission sends admin + customer once; updates and repeated publishes never re-trigger', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const notificationService = new ContactFormNotificationService(() => ({
    emails: {
      async send(payload) {
        sentPayloads.push(payload);
        return { data: { id: `email_${sentPayloads.length}` }, error: null };
      },
    },
  }));

  const origEnv = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    CONTACT_NOTIFICATION_EMAIL: process.env.CONTACT_NOTIFICATION_EMAIL,
    CONTACT_EMAIL_FROM: process.env.CONTACT_EMAIL_FROM,
  };
  process.env.RESEND_API_KEY = TEST_CONFIG.apiKey;
  process.env.CONTACT_NOTIFICATION_EMAIL = TEST_CONFIG.to;
  process.env.CONTACT_EMAIL_FROM = TEST_CONFIG.from;

  const harness = createMockStrapiForContactForm({ notificationService });
  const { mockStrapi, savedRecords, updatedRecords, addPublishedCloneRow } = harness;
  const controller = contactFormControllerFactory({ strapi: mockStrapi });

  try {
    await withMockedGlobalStrapi(mockStrapi, async () => {
      const createCtx = createMockKoaContext({
        query: { status: 'published' },
        body: { data: SAMPLE_SUBMISSION },
      });
      await submitThroughApi(controller, createCtx, harness);

      const persisted = savedRecords[0];
      const documentId = persisted.documentId as string;

      assert.equal(savedRecords.length, 1);
      assert.equal(sentPayloads.length, 2);
      assert.equal(sentPayloads.filter((p) => p.to === TEST_CONFIG.to).length, 1);
      assert.equal(
        sentPayloads.filter((p) => p.to === SAMPLE_SUBMISSION.workEmail).length,
        1
      );

      // Publishing the draft inserts a second row for the same document in
      // Strapi v5. That afterCreate must not produce a second pair of emails.
      await runAfterCreate(addPublishedCloneRow(documentId));
      assert.equal(sentPayloads.length, 2);

      // Re-publishing it again is equally silent.
      await runAfterCreate(addPublishedCloneRow(documentId));
      assert.equal(sentPayloads.length, 2);

      // An unrelated content update sends nothing at all.
      const updateCtx = createMockKoaContext({
        params: { id: documentId },
        query: { status: 'published' },
        body: { data: { message: 'Admin edit / publish update' } },
      });
      const updated = await controller.update(updateCtx, noopNext);
      await contactFormLifecycles.afterUpdate({
        result: (updated as ContactFormApiResponse).data,
      });

      assert.equal(updatedRecords.length, 1);
      assert.equal(sentPayloads.length, 2);

      // A direct re-dispatch for the same persisted document is suppressed by
      // the notification service's own guard as a second layer of protection.
      const duplicateResult = await notificationService.sendSubmissionNotifications({
        ...SAMPLE_SUBMISSION,
        documentId,
      });
      assert.equal(duplicateResult.admin.sent, false);
      assert.equal(duplicateResult.admin.reason, 'duplicate_suppressed');
      assert.equal(duplicateResult.customer.sent, false);
      assert.equal(duplicateResult.customer.reason, 'duplicate_suppressed');
      assert.equal(sentPayloads.length, 2);
    });
  } finally {
    process.env.RESEND_API_KEY = origEnv.RESEND_API_KEY;
    process.env.CONTACT_NOTIFICATION_EMAIL = origEnv.CONTACT_NOTIFICATION_EMAIL;
    process.env.CONTACT_EMAIL_FROM = origEnv.CONTACT_EMAIL_FROM;
  }
});

test('11. Unrelated career SMTP and Mailchimp integrations remain isolated and intact', () => {
  assert.equal(typeof careerNotificationService.configure, 'function');
  assert.equal(typeof careerNotificationService.sendApplicationNotification, 'function');
  assert.equal(typeof mailchimpService.configure, 'function');
  assert.equal(typeof mailchimpService.sendCampaign, 'function');
  assert.equal(typeof mailchimpService.syncSubscriber, 'function');
  assert.equal(typeof mailchimpService.sendEarlyAccessEmail, 'function');

  const indexSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'index.ts'),
    'utf8'
  );
  assert.match(indexSource, /api::sec-filing\.sec-filing/);
  assert.match(indexSource, /api::press-release\.press-release/);
  assert.match(indexSource, /api::stock-price\.stock-price/);
  assert.match(indexSource, /api::career\.career/);
  assert.match(indexSource, /api::email-alert\.email-alert/);
  assert.doesNotMatch(indexSource, /api::contact-form\.contact-form/);
});

test('12. All DigiPowerX email templates include the five exact official social media URLs without duplicates', () => {
  const officialSocialUrls = [
    'https://www.youtube.com/@DigiPowerX',
    'https://www.instagram.com/digipowerx/',
    'https://www.facebook.com/DigiPowerX/',
    'https://www.linkedin.com/company/digi-power-x/',
    'https://x.com/DigipowerX',
  ];

  const notificationService = new ContactFormNotificationService();
  const adminHtml = notificationService.buildEmailHtml(SAMPLE_SUBMISSION, TEST_CONFIG);
  const adminText = notificationService.buildEmailText(SAMPLE_SUBMISSION, TEST_CONFIG);
  const customerHtml = notificationService.buildCustomerConfirmationHtml(
    SAMPLE_SUBMISSION,
    TEST_CONFIG
  );
  const customerText = notificationService.buildCustomerConfirmationText(
    SAMPLE_SUBMISSION,
    TEST_CONFIG
  );

  const mailchimpAny = mailchimpService as any;
  const pressReleaseHtml: string = mailchimpAny.generatePressReleaseEmail(
    { title: 'Sample Press Release', date: '2026-12-31', documentId: 'pr_1' },
    'https://digipowerx.com'
  );
  const secFilingHtml: string = mailchimpAny.generateSecFilingEmail(
    { title: 'Sample 10-K', date: '2026-12-31', documentId: 'sec_1' },
    'https://digipowerx.com'
  );
  const stockPriceHtml: string = mailchimpAny.generateStockPriceEmail(
    { symbol: 'DGXX', date: '2026-12-31', close: 3.45 },
    'https://digipowerx.com'
  );
  const earlyAccessHtml: string = mailchimpAny.generateEarlyAccessEmailContent(
    'early@example.com'
  );

  const careerAny = careerNotificationService as any;
  const careerHtml: string = careerAny.generateEmailContent(
    {
      fullName: 'Jordan Vance',
      email: 'jordan@example.com',
      phone: '5550101999',
      interstedRole: 'Infrastructure Engineer',
    },
    'https://digipowerx.com/uploads/resume.pdf',
    null
  );

  const htmlTemplates = [
    { name: 'admin-notification.html', html: adminHtml },
    { name: 'customer-confirmation.html', html: customerHtml },
    { name: 'mailchimp-press-release', html: pressReleaseHtml },
    { name: 'mailchimp-sec-filing', html: secFilingHtml },
    { name: 'mailchimp-stock-price', html: stockPriceHtml },
    { name: 'mailchimp-early-access', html: earlyAccessHtml },
    { name: 'career-notification', html: careerHtml },
  ];

  for (const { name, html } of htmlTemplates) {
    assert.doesNotMatch(html, /\{\{[^}]+\}\}/, `${name} has unresolved placeholders`);
    assert.doesNotMatch(
      html,
      /https:\/\/www\.youtube\.com\/@DigipowerX/,
      `${name} has old YouTube casing`
    );

    for (const url of officialSocialUrls) {
      const occurrences = html.split(url).length - 1;
      assert.equal(
        occurrences,
        1,
        `${name} must contain ${url} exactly once (found ${occurrences})`
      );
    }

    for (const altLabel of ['YouTube', 'Instagram', 'Facebook', 'LinkedIn', 'X']) {
      assert.ok(
        html.includes(`alt="${altLabel}"`),
        `${name} missing accessible alt="${altLabel}"`
      );
    }
  }

  for (const text of [adminText, customerText]) {
    for (const url of officialSocialUrls) {
      assert.ok(text.includes(url), `Plain-text email missing ${url}`);
    }
  }
});

test('13. The content-type lifecycle is the single notification trigger for every write path', async () => {
  // The controller must stay the stock core controller: a second dispatch there
  // would double-send for public API submissions.
  const controllerSource = fs.readFileSync(
    path.join(process.cwd(), 'src/api/contact-form/controllers/contact-form.ts'),
    'utf8'
  );
  assert.doesNotMatch(controllerSource, /sendSubmissionNotifications/);
  assert.doesNotMatch(controllerSource, /sendAdminNotification/);
  assert.doesNotMatch(controllerSource, /sendCustomerConfirmation/);

  assert.equal(typeof contactFormLifecycles.afterCreate, 'function');
  assert.equal(typeof contactFormLifecycles.afterUpdate, 'function');

  const origEnv = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    CONTACT_NOTIFICATION_EMAIL: process.env.CONTACT_NOTIFICATION_EMAIL,
    CONTACT_EMAIL_FROM: process.env.CONTACT_EMAIL_FROM,
  };
  process.env.RESEND_API_KEY = TEST_CONFIG.apiKey;
  process.env.CONTACT_NOTIFICATION_EMAIL = TEST_CONFIG.to;
  process.env.CONTACT_EMAIL_FROM = TEST_CONFIG.from;

  try {
    // Content Manager writes never reach the API controller, so they are the
    // regression this lifecycle exists to fix.
    const sentPayloads: ResendEmailSendPayload[] = [];
    const notificationService = new ContactFormNotificationService(() => ({
      emails: {
        async send(payload) {
          sentPayloads.push(payload);
          return { data: { id: `cm_${sentPayloads.length}` }, error: null };
        },
      },
    }));

    const harness = createMockStrapiForContactForm({
      notificationService,
      requestUrl:
        '/content-manager/collection-types/api::contact-form.contact-form',
    });

    await withMockedGlobalStrapi(harness.mockStrapi, async () => {
      const row = await (
        harness.mockStrapi.service('api::contact-form.contact-form') as any
      ).create({ data: SAMPLE_SUBMISSION });
      await runAfterCreate(row);
    });

    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads.filter((p) => p.to === TEST_CONFIG.to).length, 1);
    assert.equal(
      sentPayloads.filter((p) => p.to === SAMPLE_SUBMISSION.workEmail).length,
      1
    );
  } finally {
    process.env.RESEND_API_KEY = origEnv.RESEND_API_KEY;
    process.env.CONTACT_NOTIFICATION_EMAIL = origEnv.CONTACT_NOTIFICATION_EMAIL;
    process.env.CONTACT_EMAIL_FROM = origEnv.CONTACT_EMAIL_FROM;
  }
});

test('14. Submission source is derived from the active request and logged without leaking data', () => {
  const makeStrapi = (url?: string) =>
    ({
      requestContext: {
        get: () => (url === undefined ? undefined : { request: { url } }),
      },
    }) as unknown as Core.Strapi;

  assert.equal(resolveSubmissionSource(makeStrapi('/api/contact-forms')), 'public API');
  assert.equal(
    resolveSubmissionSource(
      makeStrapi('/content-manager/collection-types/api::contact-form.contact-form')
    ),
    'Content Manager'
  );
  assert.equal(resolveSubmissionSource(makeStrapi()), 'internal');
  assert.equal(resolveSubmissionSource(undefined), 'internal');
});

test('15. Lifecycle logging uses the [Contact Form] prefix, reports real outcomes, and redacts secrets', async () => {
  const logged: Array<{ level: string; message: string }> = [];
  const origEnv = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    CONTACT_NOTIFICATION_EMAIL: process.env.CONTACT_NOTIFICATION_EMAIL,
    CONTACT_EMAIL_FROM: process.env.CONTACT_EMAIL_FROM,
  };
  process.env.RESEND_API_KEY = TEST_CONFIG.apiKey;
  process.env.CONTACT_NOTIFICATION_EMAIL = TEST_CONFIG.to;
  process.env.CONTACT_EMAIL_FROM = TEST_CONFIG.from;

  try {
    const notificationService = new ContactFormNotificationService(() => ({
      emails: {
        async send(payload) {
          if (payload.to === TEST_CONFIG.to) {
            return { data: { id: 'msg_admin_live' }, error: null };
          }
          return {
            data: null,
            error: {
              message: `Invalid API key re_live_should_never_be_logged`,
              name: 'validation_error',
              statusCode: 401,
            },
          };
        },
      },
    }));

    const harness = createMockStrapiForContactForm({ notificationService });
    const strapiWithLogger = Object.assign(harness.mockStrapi, {
      log: {
        info: (message: string) => logged.push({ level: 'info', message }),
        warn: (message: string) => logged.push({ level: 'warn', message }),
        error: (message: string) => logged.push({ level: 'error', message }),
      },
    }) as unknown as Core.Strapi;

    await withMockedGlobalStrapi(strapiWithLogger, async () => {
      const row = await (
        strapiWithLogger.service('api::contact-form.contact-form') as any
      ).create({ data: SAMPLE_SUBMISSION });
      await runAfterCreate(row);
    });

    const lines = logged.map((entry) => entry.message);
    for (const line of lines) {
      assert.ok(line.startsWith('[Contact Form] '), `unprefixed log line: ${line}`);
    }

    const has = (needle: string) => lines.some((line) => line.includes(needle));
    assert.ok(has('Submission received — source: public API'));
    assert.ok(has('Entry saved successfully — ID:'));
    assert.ok(has('Admin notification — sending'));
    assert.ok(has('Admin notification — ACCEPTED by Resend'));
    assert.ok(has('Admin notification — Message ID: msg_admin_live'));
    assert.ok(has('Customer confirmation — sending'));
    assert.ok(has('Customer confirmation — REJECTED by Resend'));
    assert.ok(has('Customer confirmation — FAILED'));
    assert.ok(has('Resend authentication failed'));

    // Optimistic success must never be logged for the channel that failed.
    assert.ok(!has('Customer confirmation — ACCEPTED by Resend'));

    // Secrets, credentials and customer content stay out of the logs.
    for (const line of lines) {
      assert.ok(!line.includes(TEST_CONFIG.apiKey));
      assert.ok(!line.includes('re_live_should_never_be_logged'));
      assert.ok(!line.includes(SAMPLE_SUBMISSION.message));
      assert.ok(!line.includes(SAMPLE_SUBMISSION.workEmail));
    }
    assert.ok(has('[REDACTED]'));

    assert.equal(sanitizeLogText('key re_abcdef123456 leaked'), 'key [REDACTED] leaked');
    assert.equal(
      sanitizeLogText('Authorization: Bearer abc.def-123'),
      'Authorization: [REDACTED]'
    );
  } finally {
    process.env.RESEND_API_KEY = origEnv.RESEND_API_KEY;
    process.env.CONTACT_NOTIFICATION_EMAIL = origEnv.CONTACT_NOTIFICATION_EMAIL;
    process.env.CONTACT_EMAIL_FROM = origEnv.CONTACT_EMAIL_FROM;
  }
});

test('16. A notification crash never rolls back or hides the saved entry', async () => {
  const logged: string[] = [];
  const harness = createMockStrapiForContactForm({
    notificationService: {
      async sendSubmissionNotifications() {
        throw new Error('catastrophic notification failure');
      },
    } as unknown as ContactFormNotificationService,
  });

  const strapiWithLogger = Object.assign(harness.mockStrapi, {
    log: {
      info: (message: string) => logged.push(message),
      warn: (message: string) => logged.push(message),
      error: (message: string) => logged.push(message),
    },
  }) as unknown as Core.Strapi;

  await withMockedGlobalStrapi(strapiWithLogger, async () => {
    const row = await (
      strapiWithLogger.service('api::contact-form.contact-form') as any
    ).create({ data: SAMPLE_SUBMISSION });

    // Must resolve, not reject: a rejection here would abort Strapi's create
    // transaction and lose the submission.
    await assert.doesNotReject(async () => {
      await runAfterCreate(row);
    });
    assert.equal(harness.savedRecords.length, 1);
    assert.equal(harness.rows.length, 1);
  });

  assert.ok(
    logged.some((line) => line.includes('unexpected exception')),
    'expected the crash to be logged'
  );
  assert.ok(logged.some((line) => line.includes('Entry remains saved')));
});

test('17. The three supplied Cloudinary contact icons are integrated exactly as given', () => {
  const template = loadCustomerConfirmationTemplate();
  const rendered = contactFormNotificationService.buildCustomerConfirmationHtml(
    SAMPLE_SUBMISSION,
    TEST_CONFIG
  );
  const adminTemplate = loadAdminNotificationTemplate();

  const expectedAlts = ['Email', 'Phone', 'Location'];

  CLOUDINARY_CONTACT_ICONS.forEach((url, index) => {
    for (const [label, html] of [
      ['template', template],
      ['rendered', rendered],
    ] as const) {
      // The URL must appear verbatim and exactly once - never rewritten,
      // re-versioned, or passed through a Cloudinary transformation.
      assert.equal(
        html.split(url).length - 1,
        1,
        `${label}: ${url} must appear exactly once`
      );

      const tag = html.match(new RegExp(`<img src="${url}"[^>]*>`));
      assert.ok(tag, `${label}: no <img> tag for ${url}`);
      const imgTag = tag![0];

      // Email-client-safe image markup.
      assert.match(imgTag, /width="24"/, `${label}: missing width attribute`);
      assert.match(imgTag, /height="24"/, `${label}: missing height attribute`);
      assert.match(
        imgTag,
        new RegExp(`alt="${expectedAlts[index]}"`),
        `${label}: missing or wrong alt text`
      );
      assert.match(imgTag, /display:block/, `${label}: missing display:block`);
      assert.match(imgTag, /width:24px;height:24px/, `${label}: missing inline dimensions`);
      assert.match(imgTag, /border:0/, `${label}: missing Outlook border reset`);
      assert.match(
        imgTag,
        /-ms-interpolation-mode:bicubic/,
        `${label}: missing bicubic scaling for the 48px source`
      );
    }
  });

  // Exactly three icons in the contact block, each in the original 40px column.
  const contactCells =
    rendered.match(/<td width="40" valign="middle" height="64"[^>]*><img [^>]*>/g) ?? [];
  assert.equal(contactCells.length, 3, 'contact block must hold three icon cells');

  // Every trace of the HTTP 404 assets is gone.
  for (const brokenAsset of ['icon-mail.png', 'icon-phone.png', 'icon-location.png']) {
    assert.ok(!template.includes(brokenAsset), `${brokenAsset} still referenced`);
    assert.ok(!rendered.includes(brokenAsset), `${brokenAsset} still rendered`);
  }
  assert.doesNotMatch(template, /asset_base_url/);
  assert.doesNotMatch(rendered, /role="img"/);

  // The table layout, contact details and surrounding design are preserved.
  assert.match(rendered, /Need to reach us directly\?/);
  assert.match(rendered, /href="mailto:ir@digipowerx\.com"/);
  assert.match(rendered, /ir@digipowerx\.com<\/span>/);
  assert.match(rendered, /href="tel:\+18884749222"/);
  assert.match(rendered, /888-474-9222<\/span>/);
  assert.match(rendered, /Miami, Florida, USA<\/span>/);
  assert.doesNotMatch(rendered, /\{\{[^}]+\}\}/);

  // The admin notification template is untouched by the icon work.
  assert.match(adminTemplate, /v1798698407\/icon-check_vnrl7z\.png/);
  for (const url of CLOUDINARY_CONTACT_ICONS) {
    assert.ok(!adminTemplate.includes(url), 'admin template must not gain contact icons');
  }
});

test('18. Concurrent afterCreate events for one document send exactly one pair', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const notificationService = new ContactFormNotificationService(() => ({
    emails: {
      async send(payload) {
        // Yield, so overlapping dispatches would interleave if unprotected.
        await new Promise((resolve) => setTimeout(resolve, 5));
        sentPayloads.push(payload);
        return { data: { id: `concurrent_${sentPayloads.length}` }, error: null };
      },
    },
  }));

  const origEnv = captureResendEnv();
  applyTestResendEnv();

  try {
    const harness = createMockStrapiForContactForm({ notificationService });
    await withMockedGlobalStrapi(harness.mockStrapi, async () => {
      const row = await (
        harness.mockStrapi.service('api::contact-form.contact-form') as any
      ).create({ data: SAMPLE_SUBMISSION });

      // Three simultaneous lifecycle events for the same freshly created row.
      await Promise.all([runAfterCreate(row), runAfterCreate(row), runAfterCreate(row)]);
    });

    assert.equal(sentPayloads.length, 2, 'expected exactly one admin + one customer email');
    assert.equal(sentPayloads.filter((p) => p.to === TEST_CONFIG.to).length, 1);
    assert.equal(
      sentPayloads.filter((p) => p.to === SAMPLE_SUBMISSION.workEmail).length,
      1
    );
  } finally {
    restoreResendEnv(origEnv);
  }
});

test('19. Duplicate protection survives a Strapi restart via the persisted record', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const makeService = () =>
    new ContactFormNotificationService(() => ({
      emails: {
        async send(payload) {
          sentPayloads.push(payload);
          return { data: { id: `restart_${sentPayloads.length}` }, error: null };
        },
      },
    }));

  const origEnv = captureResendEnv();
  applyTestResendEnv();

  try {
    // The core store is the only state that outlives the process.
    const storeBacking = new Map<string, unknown>();

    const first = createMockStrapiForContactForm({
      notificationService: makeService(),
      storeBacking,
    });
    let row: Record<string, unknown> = {};
    await withMockedGlobalStrapi(first.mockStrapi, async () => {
      row = await (
        first.mockStrapi.service('api::contact-form.contact-form') as any
      ).create({ data: SAMPLE_SUBMISSION });
      await runAfterCreate(row);
    });

    assert.equal(sentPayloads.length, 2);
    const documentId = row.documentId as string;
    assert.ok(
      storeBacking.has(`notified_${documentId}`),
      'a persisted notification record must exist'
    );
    const record = storeBacking.get(`notified_${documentId}`) as Record<string, any>;
    assert.equal(record.documentId, documentId);
    assert.equal(record.source, 'public API');
    assert.equal(record.admin.sent, true);
    assert.equal(record.customer.sent, true);

    // Simulate a restart: brand-new Strapi and service instances, and crucially
    // a notification service whose in-memory dedup cache is empty. Only the
    // persisted record can prevent a resend here.
    const afterRestart = createMockStrapiForContactForm({
      notificationService: makeService(),
      storeBacking,
    });
    afterRestart.rows.length = 0;
    afterRestart.rows.push(row);

    await withMockedGlobalStrapi(afterRestart.mockStrapi, async () => {
      await runAfterCreate(row);
    });

    assert.equal(sentPayloads.length, 2, 'restart must not resend notifications');
  } finally {
    restoreResendEnv(origEnv);
  }
});

test('20. Each distinct document receives its own independent notification pair', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const notificationService = new ContactFormNotificationService(() => ({
    emails: {
      async send(payload) {
        sentPayloads.push(payload);
        return { data: { id: `doc_${sentPayloads.length}` }, error: null };
      },
    },
  }));

  const origEnv = captureResendEnv();
  applyTestResendEnv();

  try {
    const harness = createMockStrapiForContactForm({ notificationService });
    const controller = contactFormControllerFactory({ strapi: harness.mockStrapi });

    await withMockedGlobalStrapi(harness.mockStrapi, async () => {
      for (const workEmail of [
        'first.sender@example.com',
        'second.sender@example.com',
        'third.sender@example.com',
      ]) {
        const ctx = createMockKoaContext({
          body: { data: { ...SAMPLE_SUBMISSION, workEmail } },
        });
        await submitThroughApi(controller, ctx, harness);

        // Publishing each one must not add a second pair.
        const persisted = harness.savedRecords[harness.savedRecords.length - 1];
        await runAfterCreate(harness.addPublishedCloneRow(persisted.documentId as string));
      }
    });

    assert.equal(harness.savedRecords.length, 3);
    assert.equal(sentPayloads.length, 6, 'three documents must yield three pairs');
    assert.equal(sentPayloads.filter((p) => p.to === TEST_CONFIG.to).length, 3);
    for (const workEmail of [
      'first.sender@example.com',
      'second.sender@example.com',
      'third.sender@example.com',
    ]) {
      assert.equal(
        sentPayloads.filter((p) => p.to === workEmail).length,
        1,
        `${workEmail} must receive exactly one confirmation`
      );
    }

    // Every document has its own persisted record.
    assert.equal(harness.storeBacking.size, 3);
  } finally {
    restoreResendEnv(origEnv);
  }
});

test('21. Notifications still work when the persistent store is unavailable', async () => {
  const sentPayloads: ResendEmailSendPayload[] = [];
  const warnings: string[] = [];
  const notificationService = new ContactFormNotificationService(() => ({
    emails: {
      async send(payload) {
        sentPayloads.push(payload);
        return { data: { id: `nostore_${sentPayloads.length}` }, error: null };
      },
    },
  }));

  const origEnv = captureResendEnv();
  applyTestResendEnv();

  try {
    const harness = createMockStrapiForContactForm({
      notificationService,
      disableStore: true,
    });
    const strapiWithLogger = Object.assign(harness.mockStrapi, {
      log: {
        info: () => {},
        warn: (message: string) => warnings.push(message),
        error: () => {},
      },
    }) as unknown as Core.Strapi;

    await withMockedGlobalStrapi(strapiWithLogger, async () => {
      const row = await (
        strapiWithLogger.service('api::contact-form.contact-form') as any
      ).create({ data: SAMPLE_SUBMISSION });
      await runAfterCreate(row);
      // The in-process layer still blocks an immediate repeat.
      await runAfterCreate(row);
    });

    assert.equal(sentPayloads.length, 2, 'notifications must still be delivered');
    assert.ok(
      warnings.some((line) => line.includes('Persistent duplicate protection unavailable')),
      'the degraded protection must be reported'
    );
  } finally {
    restoreResendEnv(origEnv);
  }
});
