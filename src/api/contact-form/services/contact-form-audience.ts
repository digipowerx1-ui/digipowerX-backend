/**
 * Contact Form → "DigipowerX Contacts" Mailchimp Marketing audience.
 *
 * WHAT THIS DOES
 * --------------
 * Adds an eligible Contact Form contact to the DEDICATED Mailchimp audience so
 * that a Mailchimp automation (built in the dashboard) can send a marketing
 * welcome. It never sends email itself and never reports email delivery.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 * ----------------------------------
 *  - It does not replace the operational Contact Form thank-you email. That
 *    acknowledgement is an operational reply to an enquiry, it must reach
 *    everyone who writes in, and it therefore stays on Resend. Routing it
 *    through a marketing audience would make an operational reply conditional
 *    on marketing consent.
 *  - It does not touch the Email Alerts audience (MAILCHIMP_LIST_ID), its tags,
 *    its members or its campaigns.
 *  - It never sets a contact to `subscribed`, never changes an existing
 *    contact's status, and never resubscribes an unsubscribed, cleaned or
 *    archived contact.
 *
 * CONSENT
 * -------
 * Submitting a Contact Form is not marketing consent. This service therefore
 * requires an EXPLICIT per-submission consent signal, and the Contact Form has
 * no such field today (see `resolveMarketingConsent`). Until that field exists
 * the service is inert by design: it reports `consent_field_absent` and
 * performs no audience operation whatsoever.
 *
 * It is additionally gated behind MAILCHIMP_CONTACTS_AUTOMATION_ENABLED, which
 * defaults to false. BOTH gates must open before a single API call is made.
 */

import crypto from 'crypto';
import mailchimp from '@mailchimp/mailchimp_marketing';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CONTACT_AUDIENCE_LOG_PREFIX = '[Contact Audience]';

/** The audience this service is allowed to write to, by name. */
export const CONTACT_AUDIENCE_EXPECTED_NAME = 'DigipowerX Contacts';

/** Tag applied so Contact Form contacts are identifiable inside the audience. */
export const CONTACT_AUDIENCE_TAG = 'CONTACT_FORM';

/** Core-store namespace for the persistent duplicate guard. */
export const STORE_NAME = 'contact-form-audience';
export const STORE_KEY_PREFIX = 'synced_';

/** Mailchimp request timeout. The SDK does not bound requests by default. */
export const DEFAULT_AUDIENCE_TIMEOUT_MS = 15000;

/**
 * Statuses that must never be overwritten. Mailchimp treats a status change
 * away from these as a resubscribe, which requires fresh permission.
 */
export const PROTECTED_MEMBER_STATUSES = [
  'unsubscribed',
  'cleaned',
  'archived',
] as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ContactAudienceReason =
  | 'automation_disabled'
  | 'missing_api_credentials'
  | 'missing_audience_id'
  | 'audience_id_collision'
  | 'consent_field_absent'
  | 'consent_not_granted'
  | 'missing_email'
  | 'invalid_email'
  | 'duplicate_suppressed'
  | 'existing_unsubscribed'
  | 'existing_cleaned'
  | 'existing_archived'
  | 'already_pending'
  | 'already_subscribed'
  | 'contact_upserted'
  | 'invalid_audience_id'
  | 'auth_failed'
  | 'rate_limited'
  | 'timeout'
  | 'network_error'
  | 'api_rejected'
  | 'exception';

/**
 * The six stages the Contact Form audience workflow must keep distinct.
 * Only the first three can ever be established by this backend; the last three
 * belong to Mailchimp and are reported as unknown, never assumed.
 */
export interface ContactAudienceResult {
  /** True when at least one Mailchimp API call was made. */
  attempted: boolean;
  /** 1. The contact was created or updated in the dedicated audience. */
  contactUpserted: boolean;
  /** 2. Explicit marketing consent was verified before any API call. */
  consentVerified: boolean;
  /** 3. The contact's status makes it eligible to enter the automation. */
  automationEligible: boolean;
  /** 4. Not observable from this backend. Always false here. */
  automationTriggered: false;
  /** 5. Not observable from this backend. Always false here. */
  emailSent: false;
  /** 6. Not observable from this backend. Always false here. */
  emailDelivered: false;
  /** Mailchimp member status after the operation, when known. */
  memberStatus?: string;
  reason: ContactAudienceReason;
  error?: string;
}

export interface ContactAudienceSubmission {
  id?: string | number | null;
  documentId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
  workEmail?: string | null;
  title?: string | null;
  phoneNumber?: string | number | bigint | null;
  /** Not mapped into the audience. Present only so the type matches the entry. */
  message?: string | null;
  /**
   * Explicit marketing consent. No such attribute exists on the Contact Form
   * content type today; it is read defensively so that adding it is the only
   * change needed to switch the workflow on.
   */
  marketingConsent?: boolean | string | null;
  marketingConsentAt?: string | Date | null;
}

export interface ContactAudienceConfig {
  apiKey: string;
  serverPrefix: string;
  audienceId: string;
  /** The Email Alerts audience, read ONLY to assert it is a different list. */
  emailAlertsAudienceId: string;
  automationEnabled: boolean;
  fromName: string;
  fromEmail: string;
  replyTo: string;
  missingKeys: string[];
  isConfigured: boolean;
}

/** The slice of the Mailchimp SDK this service uses. Injected so tests mock it. */
export interface MailchimpAudienceClient {
  getListMember(listId: string, hash: string): Promise<any>;
  setListMember(listId: string, hash: string, body: any): Promise<any>;
  updateListMemberTags(listId: string, hash: string, body: any): Promise<any>;
  getList?(listId: string): Promise<any>;
}

// ---------------------------------------------------------------------------
// Logging — operational detail only, never credentials or enquiry content
// ---------------------------------------------------------------------------

export function audienceLog(
  level: 'info' | 'warn' | 'error',
  message: string
): void {
  const line = `${CONTACT_AUDIENCE_LOG_PREFIX} ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}

/** Masks an address for logs: `jo***@example.com`. */
export function maskEmail(email: string): string {
  const trimmed = String(email || '').trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return '(invalid)';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at);
  const head = local.slice(0, Math.min(2, local.length));
  return `${head}${'*'.repeat(Math.max(1, local.length - head.length))}${domain}`;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function readEnv(name: string): string {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

function readBoolEnv(name: string): boolean {
  return readEnv(name).toLowerCase() === 'true';
}

/**
 * Reads the dedicated-audience configuration.
 *
 * Reuses the existing MAILCHIMP_API_KEY and MAILCHIMP_SERVER_PREFIX; never
 * returns or logs the key itself, only whether it is present.
 */
export function resolveContactAudienceConfig(
  overrides?: Partial<Omit<ContactAudienceConfig, 'missingKeys' | 'isConfigured'>>
): ContactAudienceConfig {
  const apiKey = overrides?.apiKey ?? readEnv('MAILCHIMP_API_KEY');
  const serverPrefix = overrides?.serverPrefix ?? readEnv('MAILCHIMP_SERVER_PREFIX');
  const audienceId = overrides?.audienceId ?? readEnv('MAILCHIMP_CONTACTS_AUDIENCE_ID');
  const emailAlertsAudienceId =
    overrides?.emailAlertsAudienceId ?? readEnv('MAILCHIMP_LIST_ID');
  const automationEnabled =
    overrides?.automationEnabled ?? readBoolEnv('MAILCHIMP_CONTACTS_AUTOMATION_ENABLED');

  const missingKeys: string[] = [];
  if (!apiKey) missingKeys.push('MAILCHIMP_API_KEY');
  if (!serverPrefix) missingKeys.push('MAILCHIMP_SERVER_PREFIX');

  return {
    apiKey,
    serverPrefix,
    audienceId,
    emailAlertsAudienceId,
    automationEnabled,
    fromName: overrides?.fromName ?? readEnv('MAILCHIMP_CONTACTS_FROM_NAME'),
    fromEmail: overrides?.fromEmail ?? readEnv('MAILCHIMP_CONTACTS_FROM_EMAIL'),
    replyTo: overrides?.replyTo ?? readEnv('MAILCHIMP_CONTACTS_REPLY_TO'),
    missingKeys,
    isConfigured: missingKeys.length === 0,
  };
}

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

/**
 * A discriminated union, so that a refusal always carries a refusal reason and
 * the compiler rejects any code that treats "granted" as a skip reason.
 */
export type MarketingConsentDecision =
  | {
      granted: true;
      reason: 'granted';
      /** When the consent signal was recorded, if supplied. */
      recordedAt?: string;
    }
  | {
      granted: false;
      reason: 'consent_field_absent' | 'consent_not_granted';
      recordedAt?: undefined;
    };

/**
 * Decides whether this submission carries explicit marketing consent.
 *
 * The Contact Form content type has no consent attribute today, so `undefined`
 * means "the form never asked" — which is NOT consent. A present-but-false
 * value means the person was asked and declined, which is also not consent but
 * is reported separately so the two cases stay distinguishable in logs.
 */
export function resolveMarketingConsent(
  submission: ContactAudienceSubmission
): MarketingConsentDecision {
  const raw = submission?.marketingConsent;

  if (raw === undefined || raw === null || raw === '') {
    return { granted: false, reason: 'consent_field_absent' };
  }

  const granted =
    raw === true ||
    (typeof raw === 'string' && ['true', 'yes', '1', 'on'].includes(raw.trim().toLowerCase()));

  if (!granted) {
    return { granted: false, reason: 'consent_not_granted' };
  }

  const at = submission.marketingConsentAt;
  return {
    granted: true,
    reason: 'granted',
    recordedAt:
      at instanceof Date
        ? at.toISOString()
        : typeof at === 'string' && at.trim()
          ? at.trim()
          : undefined,
  };
}

// ---------------------------------------------------------------------------
// Field mapping
// ---------------------------------------------------------------------------

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidEmail(value: unknown): boolean {
  return typeof value === 'string' && EMAIL_PATTERN.test(value.trim());
}

/** Mailchimp identifies a member by the MD5 of the lower-cased address. */
export function subscriberHash(email: string): string {
  return crypto.createHash('md5').update(String(email).trim().toLowerCase()).digest('hex');
}

function cleanText(value: unknown, maxLength = 100): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/**
 * Maps Contact Form fields onto the audience's merge fields.
 *
 * The audience defines FNAME, LNAME, PHONE and ADDRESS. COMPANY and TITLE are
 * only sent when the audience has been given those merge fields, so an
 * unprepared audience cannot be rejected for unknown tags.
 *
 * The enquiry message is NEVER mapped: an enquiry is operational correspondence
 * and does not belong in a marketing profile. ADDRESS is never populated
 * either, because the form does not collect a postal address.
 */
export function buildAudienceMemberPayload(
  submission: ContactAudienceSubmission,
  options?: { includeCompanyAndTitle?: boolean; consentRecordedAt?: string }
): Record<string, unknown> {
  const mergeFields: Record<string, string> = {};

  const first = cleanText(submission.firstName, 60);
  const last = cleanText(submission.lastName, 60);
  const phone = cleanText(submission.phoneNumber, 30);

  if (first) mergeFields.FNAME = first;
  if (last) mergeFields.LNAME = last;
  if (phone) mergeFields.PHONE = phone;

  if (options?.includeCompanyAndTitle) {
    const company = cleanText(submission.companyName, 100);
    const title = cleanText(submission.title, 100);
    if (company) mergeFields.COMPANY = company;
    if (title) mergeFields.TITLE = title;
  }

  const payload: Record<string, unknown> = {
    email_address: String(submission.workEmail).trim().toLowerCase(),
    // `status_if_new` only applies to a contact that does not exist yet, so an
    // existing contact's status is never touched. `pending` starts Mailchimp's
    // confirmed opt-in, which is how the audience is configured.
    status_if_new: 'pending',
    email_type: 'html',
  };

  if (Object.keys(mergeFields).length > 0) {
    payload.merge_fields = mergeFields;
  }

  if (options?.consentRecordedAt) {
    // Recorded as a note on the member, not as profile data.
    payload.timestamp_opt = options.consentRecordedAt;
  }

  return payload;
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

export function classifyMailchimpError(error: any): {
  reason: ContactAudienceReason;
  message: string;
  status: number | null;
} {
  const status: number | null =
    typeof error?.status === 'number'
      ? error.status
      : typeof error?.response?.status === 'number'
        ? error.response.status
        : null;

  const code = typeof error?.code === 'string' ? error.code : null;
  const bodyDetail =
    error?.response?.body?.detail ??
    error?.response?.text ??
    error?.message ??
    'Mailchimp request failed';

  if (status === null && code) {
    if (code === 'ETIMEDOUT' || code === 'ECONNABORTED' || code === 'ESOCKETTIMEDOUT') {
      return { reason: 'timeout', message: `Mailchimp request timed out (${code})`, status };
    }
    return {
      reason: 'network_error',
      message: `Network failure contacting Mailchimp (${code})`,
      status,
    };
  }

  if (status === 401 || status === 403) {
    return { reason: 'auth_failed', message: 'Mailchimp rejected the API credentials', status };
  }
  if (status === 404) {
    return {
      reason: 'invalid_audience_id',
      message: 'Mailchimp audience not found for the configured audience ID',
      status,
    };
  }
  if (status === 429) {
    return { reason: 'rate_limited', message: 'Mailchimp rate limited the request', status };
  }
  if (status !== null && status >= 500) {
    return { reason: 'api_rejected', message: `Mailchimp is unavailable (${status})`, status };
  }

  return {
    reason: 'api_rejected',
    message: typeof bodyDetail === 'string' ? bodyDetail : 'Mailchimp rejected the request',
    status,
  };
}

// ---------------------------------------------------------------------------
// Default client — the existing Mailchimp Marketing SDK
// ---------------------------------------------------------------------------

let sdkConfigured = false;

/**
 * Returns the shared Marketing SDK, configured with the existing credentials.
 * Calling `setConfig` with the same values the rest of the app already uses is
 * idempotent and changes nothing for other workflows.
 */
export function defaultAudienceClient(
  config: ContactAudienceConfig
): MailchimpAudienceClient {
  if (!sdkConfigured) {
    (mailchimp as any).setConfig({
      apiKey: config.apiKey,
      server: config.serverPrefix,
    });
    sdkConfigured = true;
  }
  const lists = (mailchimp as any).lists;
  return {
    getListMember: (listId, hash) => lists.getListMember(listId, hash),
    setListMember: (listId, hash, body) => lists.setListMember(listId, hash, body),
    updateListMemberTags: (listId, hash, body) =>
      lists.updateListMemberTags(listId, hash, body),
    getList: (listId) => lists.getList(listId),
  };
}

/** Rejects if the underlying promise outruns the timeout. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          const error: any = new Error(`Mailchimp request exceeded ${ms}ms`);
          error.code = 'ETIMEDOUT';
          reject(error);
        }, ms);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function baseResult(
  reason: ContactAudienceReason,
  extra?: Partial<ContactAudienceResult>
): ContactAudienceResult {
  return {
    attempted: false,
    contactUpserted: false,
    consentVerified: false,
    automationEligible: false,
    automationTriggered: false,
    emailSent: false,
    emailDelivered: false,
    reason,
    ...extra,
  };
}

export class ContactAudienceService {
  private readonly createClient: (config: ContactAudienceConfig) => MailchimpAudienceClient;
  private readonly timeoutMs: number;
  /** Guards concurrent lifecycle events inside one process. */
  private readonly inFlight = new Set<string>();

  constructor(options?: {
    clientFactory?: (config: ContactAudienceConfig) => MailchimpAudienceClient;
    timeoutMs?: number;
  }) {
    this.createClient = options?.clientFactory ?? defaultAudienceClient;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_AUDIENCE_TIMEOUT_MS;
  }

  private storeKey(documentId: string): string {
    return `${STORE_KEY_PREFIX}${documentId}`;
  }

  /** Reads the persistent "already synced" marker. Survives restarts. */
  private async readSyncRecord(strapi: any, documentId: string): Promise<unknown> {
    try {
      const store = strapi?.store?.({ type: 'core', name: STORE_NAME });
      if (!store?.get) return null;
      return await store.get({ key: this.storeKey(documentId) });
    } catch {
      return null;
    }
  }

  private async writeSyncRecord(
    strapi: any,
    documentId: string,
    value: unknown
  ): Promise<boolean> {
    try {
      const store = strapi?.store?.({ type: 'core', name: STORE_NAME });
      if (!store?.set) return false;
      await store.set({ key: this.storeKey(documentId), value });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Adds an eligible contact to the dedicated audience.
   *
   * Returns an outcome; never throws, so an audience problem can never affect
   * the saved submission or the Resend notifications.
   */
  async syncContact(options: {
    strapi?: any;
    submission: ContactAudienceSubmission;
    configOverrides?: Partial<
      Omit<ContactAudienceConfig, 'missingKeys' | 'isConfigured'>
    >;
    /** Only the audience has COMPANY/TITLE merge fields once they are added. */
    includeCompanyAndTitle?: boolean;
  }): Promise<ContactAudienceResult> {
    const { strapi, submission } = options;
    const config = resolveContactAudienceConfig(options.configOverrides);

    // --- Gate 1: the master switch ------------------------------------------
    if (!config.automationEnabled) {
      audienceLog(
        'info',
        'Audience sync disabled — MAILCHIMP_CONTACTS_AUTOMATION_ENABLED is not "true"; no Mailchimp call made'
      );
      return baseResult('automation_disabled');
    }

    // --- Gate 2: explicit marketing consent ---------------------------------
    // Checked before any configuration error is reported, so a configuration
    // fix can never be mistaken for a reason to subscribe someone.
    const consent = resolveMarketingConsent(submission);
    if (consent.reason !== 'granted') {
      audienceLog(
        'info',
        consent.reason === 'consent_field_absent'
          ? 'Audience sync skipped — the Contact Form carries no explicit marketing-consent field, so consent cannot be established'
          : 'Audience sync skipped — the submitter did not grant marketing consent'
      );
      return baseResult(consent.reason);
    }

    // --- Gate 3: configuration ----------------------------------------------
    if (!config.isConfigured) {
      audienceLog(
        'error',
        `Audience sync skipped — missing configuration: ${config.missingKeys.join(', ')}`
      );
      return baseResult('missing_api_credentials', {
        consentVerified: true,
        error: `Missing: ${config.missingKeys.join(', ')}`,
      });
    }

    if (!config.audienceId) {
      audienceLog(
        'error',
        'Audience sync skipped — MAILCHIMP_CONTACTS_AUDIENCE_ID is not set'
      );
      return baseResult('missing_audience_id', { consentVerified: true });
    }

    // The dedicated audience must never be the Email Alerts audience.
    if (
      config.emailAlertsAudienceId &&
      config.audienceId === config.emailAlertsAudienceId
    ) {
      audienceLog(
        'error',
        'Audience sync REFUSED — MAILCHIMP_CONTACTS_AUDIENCE_ID equals MAILCHIMP_LIST_ID (the Email Alerts audience)'
      );
      return baseResult('audience_id_collision', { consentVerified: true });
    }

    // --- Gate 4: recipient ---------------------------------------------------
    const email = typeof submission.workEmail === 'string' ? submission.workEmail.trim() : '';
    if (!email) {
      return baseResult('missing_email', { consentVerified: true });
    }
    if (!isValidEmail(email)) {
      audienceLog('warn', `Audience sync skipped — invalid address ${maskEmail(email)}`);
      return baseResult('invalid_email', { consentVerified: true });
    }

    // --- Gate 5: duplicate protection ---------------------------------------
    // Keyed on documentId so the draft+publish pair that Strapi v5 produces for
    // one document performs exactly one audience operation, across restarts.
    const documentId =
      typeof submission.documentId === 'string' && submission.documentId.trim()
        ? submission.documentId.trim()
        : null;

    // The in-process claim is taken SYNCHRONOUSLY, before the first `await`.
    // Reading the persistent record first would yield to the event loop and let
    // a concurrent event for the same document slip past the claim.
    let claimed = false;
    if (documentId) {
      if (this.inFlight.has(documentId)) {
        audienceLog('info', 'Audience sync skipped — a concurrent event is already handling this submission');
        return baseResult('duplicate_suppressed', { consentVerified: true });
      }
      this.inFlight.add(documentId);
      claimed = true;
    }

    try {
      if (documentId) {
        const existingRecord = await this.readSyncRecord(strapi, documentId);
        if (existingRecord) {
          audienceLog('info', 'Audience sync skipped — this submission was already synced');
          return baseResult('duplicate_suppressed', { consentVerified: true });
        }
      }

      const client = this.createClient(config);
      const hash = subscriberHash(email);

      // --- Existing contact: never override a protected status --------------
      let existingStatus: string | null = null;
      try {
        const member: any = await withTimeout(
          client.getListMember(config.audienceId, hash),
          this.timeoutMs
        );
        existingStatus = typeof member?.status === 'string' ? member.status : null;
      } catch (error: any) {
        const classified = classifyMailchimpError(error);
        // 404 means the contact is simply not on this audience yet.
        if (classified.reason !== 'invalid_audience_id') {
          audienceLog('error', `Audience lookup failed — ${classified.message}`);
          return baseResult(classified.reason, {
            attempted: true,
            consentVerified: true,
            error: classified.message,
          });
        }
      }

      if (existingStatus && (PROTECTED_MEMBER_STATUSES as readonly string[]).includes(existingStatus)) {
        audienceLog(
          'warn',
          `Audience sync skipped — ${maskEmail(email)} is "${existingStatus}" and must not be resubscribed`
        );
        const reason: ContactAudienceReason =
          existingStatus === 'unsubscribed'
            ? 'existing_unsubscribed'
            : existingStatus === 'cleaned'
              ? 'existing_cleaned'
              : 'existing_archived';
        return baseResult(reason, {
          attempted: true,
          consentVerified: true,
          memberStatus: existingStatus,
        });
      }

      if (existingStatus === 'subscribed' || existingStatus === 'pending') {
        // Already on the audience and already eligible. Re-sending the upsert
        // would re-enter the contact into the automation for no reason.
        audienceLog(
          'info',
          `Audience sync skipped — ${maskEmail(email)} is already "${existingStatus}"`
        );
        if (documentId) {
          await this.writeSyncRecord(strapi, documentId, {
            syncedAt: new Date().toISOString(),
            outcome: 'already_present',
            status: existingStatus,
          });
        }
        return baseResult(
          existingStatus === 'subscribed' ? 'already_subscribed' : 'already_pending',
          {
            attempted: true,
            consentVerified: true,
            automationEligible: existingStatus === 'subscribed',
            memberStatus: existingStatus,
          }
        );
      }

      // --- Upsert -------------------------------------------------------------
      const payload = buildAudienceMemberPayload(submission, {
        includeCompanyAndTitle: options.includeCompanyAndTitle,
        consentRecordedAt: consent.recordedAt,
      });

      const response: any = await withTimeout(
        client.setListMember(config.audienceId, hash, payload),
        this.timeoutMs
      );

      const resultStatus =
        typeof response?.status === 'string' ? response.status : 'pending';

      // Tag the contact so Contact Form arrivals stay identifiable. A tag
      // failure must not invalidate a successful upsert.
      try {
        await withTimeout(
          client.updateListMemberTags(config.audienceId, hash, {
            tags: [{ name: CONTACT_AUDIENCE_TAG, status: 'active' }],
          }),
          this.timeoutMs
        );
      } catch (error: any) {
        audienceLog(
          'warn',
          `Contact added but tagging failed — ${classifyMailchimpError(error).message}`
        );
      }

      if (documentId) {
        await this.writeSyncRecord(strapi, documentId, {
          syncedAt: new Date().toISOString(),
          outcome: 'upserted',
          status: resultStatus,
        });
      }

      audienceLog(
        'info',
        `Contact upserted into the dedicated audience — ${maskEmail(email)} — status: ${resultStatus}. ` +
          'This is an audience operation only: it does not confirm that any automation ran, or that an email was sent or delivered.'
      );

      return {
        attempted: true,
        contactUpserted: true,
        consentVerified: true,
        // A `pending` contact has not yet confirmed; most journeys only run for
        // `subscribed` contacts, so eligibility is NOT assumed here.
        automationEligible: resultStatus === 'subscribed',
        automationTriggered: false,
        emailSent: false,
        emailDelivered: false,
        memberStatus: resultStatus,
        reason: 'contact_upserted',
      };
    } catch (error: any) {
      const classified = classifyMailchimpError(error);
      audienceLog('error', `Audience sync failed — ${classified.message}`);
      return baseResult(classified.reason, {
        attempted: true,
        consentVerified: true,
        error: classified.message,
      });
    } finally {
      if (claimed && documentId) this.inFlight.delete(documentId);
    }
  }
}

export const contactAudienceService = new ContactAudienceService();

export default () => contactAudienceService;
