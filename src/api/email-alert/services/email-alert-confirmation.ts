/**
 * email-alert confirmation service
 *
 * Renders and dispatches the ONE unified Email Alerts confirmation email from
 * `email-templates/email-alerts-unified-confirmation.html`.
 *
 * Design notes:
 *  - One subscription event produces exactly one email, whatever combination of
 *    categories the subscriber selected. Preference synchronisation with
 *    Mailchimp may touch several tags, but confirmation dispatch is a single
 *    central operation (`sendConfirmation`).
 *  - The three category sections are delimited in the template with
 *    `<!-- BEGIN alert:x -->` / `<!-- END alert:x -->` HTML comments. Sections
 *    for unselected categories are removed. Because the markers are comments,
 *    a rendering failure can never leak conditional syntax to a subscriber.
 *  - Duplicate protection is backed by the Strapi core store, not by in-memory
 *    state alone, so it survives process restarts.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import mailchimp from '@mailchimp/mailchimp_marketing';

export const EMAIL_ALERT_CONFIRMATION_SUBJECT =
  'Your DigiPowerX Email Alerts Subscription Is Confirmed';

/** Category identifiers, matching the template's `alert:` marker names. */
export const ALERT_CATEGORIES = [
  'press_releases',
  'sec_filings',
  'stock_information',
] as const;

export type AlertCategory = (typeof ALERT_CATEGORIES)[number];

/** Maps a category to the Mailchimp tag the rest of the system already uses. */
export const CATEGORY_TO_MAILCHIMP_TAG: Record<AlertCategory, string> = {
  press_releases: 'PRESS_RELEASES',
  sec_filings: 'SEC_FILINGS',
  stock_information: 'STOCK_PRICES',
};

const TEMPLATE_RELATIVE_PATH = path.join(
  'email-templates',
  'email-alerts-unified-confirmation.html'
);

const PLACEHOLDER_REGEX = /\{\{([a-zA-Z0-9_]+)\}\}/g;

const STORE_NAME = 'email-alert-confirmations';
const STORE_KEY_PREFIX = 'confirmed_';

const LOG_PREFIX = '[Email Alerts]';

/** Mailchimp merge tags are passed through URL validation unchanged. */
const MAILCHIMP_MERGE_TAG_REGEX = /^\*\|[A-Z0-9_:]+\|\*$/;

/** In-process claim, so two concurrent events in one process cannot both send. */
const inFlightEmails = new Set<string>();

let templateCache: string | null = null;

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function alertLog(level: 'info' | 'warn' | 'error', message: string): void {
  const logger = (globalThis as any)?.strapi?.log;
  const line = `${LOG_PREFIX} ${message}`;
  if (logger && typeof logger[level] === 'function') {
    logger[level](line);
    return;
  }
  // eslint-disable-next-line no-console
  (console as any)[level === 'warn' ? 'warn' : level === 'error' ? 'error' : 'log'](line);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Validates a value destined for an `href`. Returns null when the value is not
 * a safe https URL, so a bad value can never break out of the attribute.
 * Mailchimp merge tags (e.g. `*|UNSUB|*`) are allowed through unchanged.
 */
export function validateTemplateUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (MAILCHIMP_MERGE_TAG_REGEX.test(trimmed)) {
    return trimmed;
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed) || /[<>"'`\\]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') {
    return null;
  }
  return trimmed;
}

/**
 * Resolves the template by walking up from this module, so it works from `src/`
 * under ts-node and from `dist/` after a production build, independently of
 * process.cwd(). No machine-specific absolute path is ever used.
 */
export function resolveEmailAlertsTemplatePath(explicitPath?: string): string {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Email Alerts template not found at: ${resolved}`);
    }
    return resolved;
  }

  let currentDir = __dirname;
  for (let depth = 0; depth < 12; depth += 1) {
    const candidate = path.join(currentDir, TEMPLATE_RELATIVE_PATH);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  const cwdCandidate = path.resolve(process.cwd(), TEMPLATE_RELATIVE_PATH);
  if (fs.existsSync(cwdCandidate)) {
    return cwdCandidate;
  }

  throw new Error(
    `Email Alerts template not found. Expected ${TEMPLATE_RELATIVE_PATH} near ${__dirname} or ${process.cwd()}.`
  );
}

/** Reads the template once per process. Restart Strapi after editing it. */
export function loadEmailAlertsTemplate(explicitPath?: string): string {
  if (explicitPath) {
    return fs.readFileSync(resolveEmailAlertsTemplatePath(explicitPath), 'utf8');
  }
  if (templateCache === null) {
    templateCache = fs.readFileSync(resolveEmailAlertsTemplatePath(), 'utf8');
  }
  return templateCache;
}

/** Removes the marker block of every category that was NOT selected. */
export function applyAlertConditionals(
  html: string,
  selected: readonly AlertCategory[]
): string {
  let output = html;
  for (const category of ALERT_CATEGORIES) {
    if (selected.includes(category)) {
      continue;
    }
    const pattern = new RegExp(
      `<!--\\s*BEGIN alert:${category}\\s*-->[\\s\\S]*?<!--\\s*END alert:${category}\\s*-->\\s*`,
      'g'
    );
    output = output.replace(pattern, '');
  }
  return output;
}

export interface EmailAlertTemplateUrls {
  websiteUrl: string;
  investorRelationsUrl: string;
  pressReleasesUrl: string;
  secFilingsUrl: string;
  stockInformationUrl: string;
  managePreferencesUrl: string;
  unsubscribeUrl: string;
  privacyPolicyUrl: string;
  companyName: string;
  companyMailingAddress: string;
}

/**
 * Reads the template's link and footer configuration.
 *
 * Every URL defaults to the public site root rather than to an invented path,
 * so an unconfigured deployment still produces working links. The footer
 * company details and the unsubscribe link default to Mailchimp merge tags, so
 * Mailchimp fills them from the audience's own compliance settings.
 */
export function resolveTemplateUrls(
  overrides?: Partial<EmailAlertTemplateUrls>
): EmailAlertTemplateUrls {
  const websiteUrl =
    process.env.EMAIL_ALERT_WEBSITE_URL ||
    process.env.FRONTEND_URL ||
    'https://www.digipowerx.com/';

  const resolved: EmailAlertTemplateUrls = {
    websiteUrl,
    investorRelationsUrl:
      process.env.EMAIL_ALERT_INVESTOR_RELATIONS_URL || websiteUrl,
    pressReleasesUrl: process.env.EMAIL_ALERT_PRESS_RELEASES_URL || websiteUrl,
    secFilingsUrl: process.env.EMAIL_ALERT_SEC_FILINGS_URL || websiteUrl,
    stockInformationUrl:
      process.env.EMAIL_ALERT_STOCK_INFORMATION_URL || websiteUrl,
    managePreferencesUrl:
      process.env.EMAIL_ALERT_MANAGE_PREFERENCES_URL || '*|UPDATE_PROFILE|*',
    unsubscribeUrl: '*|UNSUB|*',
    privacyPolicyUrl: process.env.EMAIL_ALERT_PRIVACY_POLICY_URL || websiteUrl,
    companyName: '*|LIST:COMPANY|*',
    companyMailingAddress: '*|LIST:ADDRESS|*',
    ...overrides,
  };

  return resolved;
}

export interface RenderConfirmationInput {
  email: string;
  selected: readonly AlertCategory[];
  urls?: Partial<EmailAlertTemplateUrls>;
}

/**
 * Renders the unified confirmation email: conditional sections first, then a
 * single placeholder pass. Throws rather than emitting an email that still
 * carries an unresolved placeholder.
 */
export function renderEmailAlertsConfirmation(
  template: string,
  { email, selected, urls }: RenderConfirmationInput
): string {
  if (!selected || selected.length === 0) {
    throw new Error(
      'Refusing to render an Email Alerts confirmation with no selected categories'
    );
  }

  const resolvedUrls = resolveTemplateUrls(urls);

  const urlTokens: Record<string, string> = {
    website_url: resolvedUrls.websiteUrl,
    investor_relations_url: resolvedUrls.investorRelationsUrl,
    press_releases_url: resolvedUrls.pressReleasesUrl,
    sec_filings_url: resolvedUrls.secFilingsUrl,
    stock_information_url: resolvedUrls.stockInformationUrl,
    manage_preferences_url: resolvedUrls.managePreferencesUrl,
    unsubscribe_url: resolvedUrls.unsubscribeUrl,
    privacy_policy_url: resolvedUrls.privacyPolicyUrl,
  };

  const tokens: Record<string, string> = {
    email: escapeHtml(email),
    company_name: escapeHtml(resolvedUrls.companyName),
    company_mailing_address: escapeHtml(resolvedUrls.companyMailingAddress),
  };

  for (const [key, value] of Object.entries(urlTokens)) {
    const safe = validateTemplateUrl(value);
    if (safe === null) {
      throw new Error(
        `Invalid or untrusted URL for Email Alerts template placeholder {{${key}}}`
      );
    }
    tokens[key] = escapeHtml(safe);
  }

  const html = applyAlertConditionals(template, selected).replace(
    PLACEHOLDER_REGEX,
    (match, key: string) => {
      if (!Object.prototype.hasOwnProperty.call(tokens, key)) {
        throw new Error(`Unresolved Email Alerts template placeholder: ${match}`);
      }
      return tokens[key];
    }
  );

  return html;
}

// ---------------------------------------------------------------------------
// Preference mapping
// ---------------------------------------------------------------------------

export interface EmailAlertRecord {
  email?: string | null;
  pressReleases?: boolean | null;
  secFilings?: boolean | null;
  stockDetailEndOfDay?: boolean | null;
}

/** Maps a stored Email Alert record to the set of selected category ids. */
export function selectedCategoriesFromRecord(
  record: EmailAlertRecord
): AlertCategory[] {
  const selected: AlertCategory[] = [];
  if (record.pressReleases === true) selected.push('press_releases');
  if (record.secFilings === true) selected.push('sec_filings');
  if (record.stockDetailEndOfDay === true) selected.push('stock_information');
  return selected;
}

/** Normalises and validates an incoming list of category identifiers. */
export function normalizeCategories(input: unknown): {
  selected: AlertCategory[];
  unsupported: string[];
} {
  const values = Array.isArray(input) ? input : [];
  const selected: AlertCategory[] = [];
  const unsupported: string[] = [];

  for (const raw of values) {
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    // Accept the singular aliases used in the public API payload.
    const canonical =
      value === 'press_release'
        ? 'press_releases'
        : value === 'sec_filing'
          ? 'sec_filings'
          : value === 'stock_detail' || value === 'stock_detail_end_of_day'
            ? 'stock_information'
            : value;

    if ((ALERT_CATEGORIES as readonly string[]).includes(canonical)) {
      if (!selected.includes(canonical as AlertCategory)) {
        selected.push(canonical as AlertCategory);
      }
    } else if (value) {
      unsupported.push(String(raw));
    }
  }

  return { selected, unsupported };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export type ConfirmationOutcome =
  | 'sent'
  | 'skipped_no_categories'
  | 'skipped_already_confirmed'
  | 'skipped_unsubscribed'
  | 'skipped_not_configured'
  | 'skipped_in_flight'
  | 'failed';

export interface ConfirmationResult {
  outcome: ConfirmationOutcome;
  campaignId?: string;
  newCategories?: AlertCategory[];
  reason?: string;
}

export function subscriberHash(email: string): string {
  return crypto.createHash('md5').update(email.trim().toLowerCase()).digest('hex');
}

function storeKey(email: string): string {
  return `${STORE_KEY_PREFIX}${subscriberHash(email)}`;
}

/** Reads the set of categories this address has already been confirmed for. */
async function readConfirmedCategories(
  strapi: any,
  email: string
): Promise<AlertCategory[] | null> {
  if (typeof strapi?.store !== 'function') {
    return null;
  }
  try {
    const store = strapi.store({ type: 'core', name: STORE_NAME });
    const value = await store.get({ key: storeKey(email) });
    if (!value || !Array.isArray(value)) {
      return [];
    }
    return value.filter((v: unknown): v is AlertCategory =>
      (ALERT_CATEGORIES as readonly string[]).includes(v as string)
    );
  } catch (error) {
    alertLog(
      'warn',
      `Could not read the confirmation record; proceeding without it: ${
        (error as Error)?.message ?? 'unknown error'
      }`
    );
    return null;
  }
}

async function writeConfirmedCategories(
  strapi: any,
  email: string,
  categories: readonly AlertCategory[]
): Promise<void> {
  if (typeof strapi?.store !== 'function') {
    return;
  }
  try {
    const store = strapi.store({ type: 'core', name: STORE_NAME });
    await store.set({ key: storeKey(email), value: [...categories] });
  } catch (error) {
    alertLog(
      'warn',
      `Could not persist the confirmation record: ${
        (error as Error)?.message ?? 'unknown error'
      }`
    );
  }
}

export class EmailAlertConfirmationService {
  /**
   * Looks up the subscriber's current Mailchimp status.
   * Returns null when the member does not exist yet, or when the status cannot
   * be determined.
   */
  async getMemberStatus(
    listId: string,
    email: string
  ): Promise<string | null> {
    try {
      const member: any = await (mailchimp as any).lists.getListMember(
        listId,
        subscriberHash(email)
      );
      return typeof member?.status === 'string' ? member.status : null;
    } catch {
      // 404 simply means this address is not on the audience yet.
      return null;
    }
  }

  /**
   * Sends exactly ONE consolidated confirmation email.
   *
   * Returns the outcome rather than throwing, so a confirmation failure can
   * never roll back the subscription that triggered it.
   */
  async sendConfirmation(options: {
    strapi: any;
    email: string;
    selected: readonly AlertCategory[];
    /** Skip the duplicate guard. Only used by the authorised manual test. */
    force?: boolean;
  }): Promise<ConfirmationResult> {
    const { strapi, force = false } = options;
    const email = String(options.email || '').trim().toLowerCase();
    const selected = options.selected ?? [];

    if (!email) {
      return { outcome: 'failed', reason: 'missing email address' };
    }

    if (selected.length === 0) {
      alertLog('info', 'No alert categories selected — no confirmation sent.');
      return { outcome: 'skipped_no_categories' };
    }

    const apiKey = process.env.MAILCHIMP_API_KEY;
    const serverPrefix = process.env.MAILCHIMP_SERVER_PREFIX;
    const listId = process.env.MAILCHIMP_LIST_ID;
    if (!apiKey || !serverPrefix || !listId) {
      alertLog(
        'warn',
        'Mailchimp is not configured — confirmation email skipped.'
      );
      return { outcome: 'skipped_not_configured' };
    }

    // ---- in-process concurrency claim -------------------------------------
    if (!force) {
      if (inFlightEmails.has(email)) {
        alertLog(
          'info',
          'A confirmation for this subscriber is already in flight — not sending a second one.'
        );
        return { outcome: 'skipped_in_flight' };
      }
      inFlightEmails.add(email);
    }

    try {
      // ---- durable duplicate guard ----------------------------------------
      let newCategories: AlertCategory[] = [...selected];
      if (!force) {
        const confirmed = await readConfirmedCategories(strapi, email);
        if (confirmed !== null) {
          newCategories = selected.filter((c) => !confirmed.includes(c));
          if (newCategories.length === 0) {
            alertLog(
              'info',
              'Preferences already confirmed for this subscriber — no duplicate sent.'
            );
            return {
              outcome: 'skipped_already_confirmed',
              newCategories: [],
            };
          }
          // Record BEFORE dispatch, so a crash mid-send cannot cause a resend.
          await writeConfirmedCategories(strapi, email, [
            ...new Set([...confirmed, ...selected]),
          ]);
        } else {
          await writeConfirmedCategories(strapi, email, selected);
        }
      }

      // ---- never silently resubscribe --------------------------------------
      const status = await this.getMemberStatus(listId, email);
      if (status === 'unsubscribed' || status === 'cleaned') {
        alertLog(
          'warn',
          `Subscriber status is "${status}" — respecting it and sending nothing.`
        );
        return { outcome: 'skipped_unsubscribed', reason: status };
      }

      // ---- render ONE email -------------------------------------------------
      const html = renderEmailAlertsConfirmation(loadEmailAlertsTemplate(), {
        email,
        selected,
      });

      // ---- ONE central send operation --------------------------------------
      const campaign: any = await (mailchimp as any).campaigns.create({
        type: 'regular',
        recipients: {
          list_id: listId,
          segment_opts: {
            match: 'all',
            conditions: [
              {
                condition_type: 'EmailAddress',
                field: 'merge0',
                op: 'is',
                value: email,
              },
            ],
          },
        },
        settings: {
          subject_line: EMAIL_ALERT_CONFIRMATION_SUBJECT,
          from_name: process.env.MAILCHIMP_FROM_NAME || 'DigiPowerX',
          reply_to: process.env.MAILCHIMP_REPLY_TO || 'ir@digipowerx.com',
          title: `Email Alerts Confirmation - ${email} - ${new Date().toISOString()}`,
        },
      });

      if (!campaign?.id) {
        throw new Error('Mailchimp did not return a campaign id');
      }

      await (mailchimp as any).campaigns.setContent(campaign.id, { html });
      await (mailchimp as any).campaigns.send(campaign.id);

      alertLog(
        'info',
        `Confirmation sent — categories: ${selected.join(', ')} — campaign ${campaign.id}`
      );

      return {
        outcome: 'sent',
        campaignId: campaign.id,
        newCategories,
      };
    } catch (error: any) {
      const reason =
        error?.response?.body?.detail || error?.message || 'unknown error';
      alertLog('error', `Confirmation FAILED: ${reason}`);
      return { outcome: 'failed', reason };
    } finally {
      if (!force) {
        inFlightEmails.delete(email);
      }
    }
  }
}

export const emailAlertConfirmationService = new EmailAlertConfirmationService();
