import fs from 'node:fs';
import path from 'node:path';
import { Resend } from 'resend';

import { createContactEmailClient } from './providers/mailchimp-transactional';

export const ADMIN_NOTIFICATION_TEMPLATE_RELATIVE_PATH = path.join(
  'email-templates',
  'contact-form',
  'admin-notification.html'
);

export const CUSTOMER_CONFIRMATION_TEMPLATE_RELATIVE_PATH = path.join(
  'email-templates',
  'contact-form',
  'customer-confirmation.html'
);

export const CUSTOMER_CONFIRMATION_SUBJECT = 'Thank you for contacting DigiPowerX';
export const DEFAULT_WEBSITE_URL = 'https://digipowerx.com';
export const DEFAULT_COMPANY_NAME = 'DigiPowerX';
export const EMPTY_FIELD_FALLBACK = '—';
export const CUSTOMER_FIRST_NAME_FALLBACK = 'there';

export const DEFAULT_SOCIAL_URLS = {
  x: 'https://x.com/DigipowerX',
  linkedin: 'https://www.linkedin.com/company/digi-power-x/',
  facebook: 'https://www.facebook.com/DigiPowerX/',
  instagram: 'https://www.instagram.com/digipowerx/',
  youtube: 'https://www.youtube.com/@DigiPowerX',
} as const;

const SAFE_EMAIL_REGEX =
  /^[^\s@<>'"\\?&#;,:]+@[^\s@<>'"\\?&#;,:]+(?:\.[^\s@<>'"\\?&#;,:]+)+$/;
const DISPLAY_NAME_EMAIL_REGEX =
  /^[^<>]+<\s*([^\s@<>'"\\?&#;,:]+@[^\s@<>'"\\?&#;,:]+(?:\.[^\s@<>'"\\?&#;,:]+)+)\s*>$/;
const SAFE_PHONE_REGEX = /^\+?[\d\s().-]+$/;
const PLACEHOLDER_REGEX = /\{\{([a-zA-Z0-9_]+)\}\}/g;
const OPTIONAL_PHONE_BLOCK_REGEX =
  /<!-- BEGIN optional:phone -->([\s\S]*?)<!-- END optional:phone -->/g;
const MAX_DEDUP_CACHE_SIZE = 10_000;

export interface ContactFormSubmission {
  id?: string | number | null;
  documentId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
  workEmail?: string | null;
  title?: string | null;
  phoneNumber?: string | number | bigint | null;
  message?: string | null;
  createdAt?: string | Date | null;
}

export interface ContactTemplateRenderOptions {
  websiteUrl?: string;
  assetBaseUrl?: string;
  privacyPolicyUrl?: string;
  investorRelationsUrl?: string;
  socialXUrl?: string;
  socialLinkedinUrl?: string;
  socialFacebookUrl?: string;
  socialInstagramUrl?: string;
  socialYoutubeUrl?: string;
  companyName?: string;
  companyMailingAddress?: string;
  templatePath?: string;
  customerTemplatePath?: string;
}

export interface ContactNotificationConfig extends ContactTemplateRenderOptions {
  apiKey?: string;
  to?: string;
  from?: string;
  customerReplyTo?: string;
}

export interface ContactNotificationSendResult {
  sent: boolean;
  emailId?: string;
  reason?:
    | 'missing_configuration'
    | 'invalid_configuration'
    | 'missing_customer_email'
    | 'invalid_customer_email'
    | 'duplicate_suppressed'
    | 'template_error'
    | 'resend_error'
    | 'exception';
  error?: string;
}

export interface ContactDualNotificationResult {
  admin: ContactNotificationSendResult;
  customer: ContactNotificationSendResult;
}

export interface ResendEmailSendPayload {
  from: string;
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
}

export interface ResendEmailClient {
  emails: {
    send: (payload: ResendEmailSendPayload) => Promise<{
      data?: { id?: string } | null;
      error?: {
        message?: string;
        name?: string;
        statusCode?: number | null;
      } | null;
    }>;
  };
}

export type ResendClientFactory = (apiKey: string) => ResendEmailClient;

const templateCache = new Map<string, string>();

export const CONTACT_LOG_PREFIX = '[Contact Form]';

const SECRET_LIKE_PATTERNS: RegExp[] = [
  /re_[A-Za-z0-9_-]{6,}/g,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
];

export type ContactLogLevel = 'info' | 'warn' | 'error';

/** Human-readable channel names used in every `[Contact Form]` log line. */
export const ADMIN_CHANNEL_LABEL = 'Admin notification';
export const CUSTOMER_CHANNEL_LABEL = 'Customer confirmation';
export type ContactChannelLabel =
  | typeof ADMIN_CHANNEL_LABEL
  | typeof CUSTOMER_CHANNEL_LABEL;

/**
 * Strips anything that resembles an API key or bearer token out of a log line and
 * caps its length, so Resend/transport messages can never leak credentials.
 */
export function sanitizeLogText(value: unknown, maxLength = 300): string {
  let text = typeof value === 'string' ? value : String(value ?? '');
  text = text.replace(/[\r\n]+/g, ' ').trim();

  for (const pattern of SECRET_LIKE_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }

  if (text.length > maxLength) {
    text = `${text.slice(0, maxLength)}…`;
  }

  return text || 'unknown error';
}

/**
 * Emits a `[Contact Form]` log line through the Strapi logger when it is available
 * (matching the rest of the backend), falling back to the console outside Strapi.
 */
export function contactFormLog(level: ContactLogLevel, message: string): void {
  const line = `${CONTACT_LOG_PREFIX} ${message}`;
  const strapiLogger = (
    globalThis as {
      strapi?: { log?: Partial<Record<ContactLogLevel, (msg: string) => void>> };
    }
  ).strapi?.log;

  const emit = strapiLogger?.[level];
  if (typeof emit === 'function') {
    emit.call(strapiLogger, line);
    return;
  }

  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.info(line);
  }
}

/**
 * Logs a failed notification attempt using the agreed two-line shape:
 *   [Contact Form] <Channel> — FAILED
 *   [Contact Form] Error: <sanitized reason>
 */
function logChannelFailure(
  channelLabel: ContactChannelLabel,
  reason: string,
  level: Extract<ContactLogLevel, 'warn' | 'error'> = 'error'
): void {
  contactFormLog(level, `${channelLabel} — FAILED`);
  contactFormLog(level, `Error: ${sanitizeLogText(reason)}`);
}

/**
 * Escapes HTML special characters so user-submitted strings cannot inject markup or scripts.
 */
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

function normalizeOptionalField(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value).trim();
}

function sanitizeHeaderText(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Validates an email address and rejects characters that could enable mailto query or attribute injection.
 */
export function isValidEmail(value: string): boolean {
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) {
    return false;
  }
  return SAFE_EMAIL_REGEX.test(value);
}

function isValidFromAddress(value: string): boolean {
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) {
    return false;
  }
  if (isValidEmail(value)) {
    return true;
  }
  const match = value.match(DISPLAY_NAME_EMAIL_REGEX);
  return Boolean(match && isValidEmail(match[1]));
}

function parseRecipients(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Builds a validated, URI-encoded mailto link or returns null when the email is absent or unsafe.
 */
export function buildMailtoHref(rawEmail: string): string | null {
  const email = normalizeOptionalField(rawEmail);
  if (!isValidEmail(email)) {
    return null;
  }
  const atIndex = email.lastIndexOf('@');
  const localPart = email.slice(0, atIndex);
  const domainPart = email.slice(atIndex + 1);
  const encodedEmail = `${encodeURIComponent(localPart)}@${encodeURIComponent(domainPart)}`;
  return `mailto:${encodedEmail}?subject=Your%20DigiPowerX%20enquiry`;
}

/**
 * Builds a sanitized tel: URI from a phone number or returns null when absent or invalid.
 */
export function buildTelHref(rawPhone: string): string | null {
  const phone = normalizeOptionalField(rawPhone);
  if (!phone || !SAFE_PHONE_REGEX.test(phone)) {
    return null;
  }
  const hasPlus = phone.startsWith('+');
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 3 || digits.length > 20) {
    return null;
  }
  return `tel:${hasPlus ? '+' : ''}${digits}`;
}

/**
 * Validates that a configured public URL uses HTTPS, has no embedded credentials, and targets a public hostname.
 */
export function validateTrustedUrl(
  rawUrl: string,
  options?: { stripTrailingSlash?: boolean }
): string | null {
  const trimmed = normalizeOptionalField(rawUrl);
  if (
    !trimmed ||
    /[\s\u0000-\u001f\u007f]/.test(trimmed) ||
    /[<>"'`\\]/.test(trimmed)
  ) {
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
  if (parsed.username || parsed.password) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    !host.includes('.') ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '[::1]' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return null;
  }

  const normalized = parsed.toString();
  return options?.stripTrailingSlash ? normalized.replace(/\/+$/, '') : normalized;
}

function formatSubmissionTimestamp(createdAt?: string | Date | null): string | null {
  if (!createdAt) {
    return null;
  }
  const date = createdAt instanceof Date ? createdAt : new Date(createdAt);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

/**
 * Builds the administrator notification email subject line without header-injection characters.
 */
export function buildEmailSubject(submission: ContactFormSubmission): string {
  const firstName = sanitizeHeaderText(normalizeOptionalField(submission.firstName));
  const lastName = sanitizeHeaderText(normalizeOptionalField(submission.lastName));
  const fullName = [firstName, lastName].filter(Boolean).join(' ');
  return fullName ? `New contact enquiry from ${fullName}` : 'New contact enquiry';
}

function resolveTemplatePathByRelative(
  relativePath: string,
  explicitPath?: string
): string {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Contact-Form email template not found at: ${resolved}`);
    }
    return resolved;
  }

  let currentDir = __dirname;
  for (let depth = 0; depth < 10; depth += 1) {
    const candidate = path.join(currentDir, relativePath);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  const cwdCandidate = path.resolve(process.cwd(), relativePath);
  if (fs.existsSync(cwdCandidate)) {
    return cwdCandidate;
  }

  throw new Error(`Contact-Form email template not found at ${relativePath}`);
}

function loadTemplateByRelative(relativePath: string, explicitPath?: string): string {
  const resolvedPath = resolveTemplatePathByRelative(relativePath, explicitPath);
  const cached = templateCache.get(resolvedPath);
  if (cached !== undefined) {
    return cached;
  }
  const html = fs.readFileSync(resolvedPath, 'utf8');
  templateCache.set(resolvedPath, html);
  return html;
}

/**
 * Resolves the Contact-Form admin notification HTML template independently of process.cwd().
 */
export function resolveAdminNotificationTemplatePath(explicitPath?: string): string {
  return resolveTemplatePathByRelative(
    ADMIN_NOTIFICATION_TEMPLATE_RELATIVE_PATH,
    explicitPath
  );
}

/**
 * Loads the Contact-Form admin notification HTML template from disk (cached per resolved path).
 */
export function loadAdminNotificationTemplate(explicitPath?: string): string {
  return loadTemplateByRelative(ADMIN_NOTIFICATION_TEMPLATE_RELATIVE_PATH, explicitPath);
}

/**
 * Resolves the Contact-Form customer confirmation HTML template independently of process.cwd().
 */
export function resolveCustomerConfirmationTemplatePath(explicitPath?: string): string {
  return resolveTemplatePathByRelative(
    CUSTOMER_CONFIRMATION_TEMPLATE_RELATIVE_PATH,
    explicitPath
  );
}

/**
 * Loads the Contact-Form customer confirmation HTML template from disk (cached per resolved path).
 */
export function loadCustomerConfirmationTemplate(explicitPath?: string): string {
  return loadTemplateByRelative(
    CUSTOMER_CONFIRMATION_TEMPLATE_RELATIVE_PATH,
    explicitPath
  );
}

interface ResolvedTemplateSettings {
  websiteUrl: string;
  assetBaseUrl: string;
  privacyPolicyUrl: string;
  investorRelationsUrl: string;
  socialXUrl: string;
  socialLinkedinUrl: string;
  socialFacebookUrl: string;
  socialInstagramUrl: string;
  socialYoutubeUrl: string;
  companyName: string;
  companyMailingAddress: string;
  invalidKeys: string[];
}

function resolveOptionalTrustedUrl(
  overrideValue: string | undefined,
  envKeys: string[],
  fallbackUrl: string,
  overrideKeyName: string,
  invalidKeys: string[],
  options?: { stripTrailingSlash?: boolean }
): string {
  let raw = '';
  let sourceKey = overrideKeyName;

  if (overrideValue !== undefined) {
    raw = normalizeOptionalField(overrideValue);
    sourceKey = overrideKeyName;
  } else {
    for (const envKey of envKeys) {
      const candidate = normalizeOptionalField(process.env[envKey]);
      if (candidate) {
        raw = candidate;
        sourceKey = envKey;
        break;
      }
    }
  }

  if (!raw) {
    return fallbackUrl;
  }

  const validated = validateTrustedUrl(raw, options);
  if (!validated) {
    invalidKeys.push(sourceKey);
    return fallbackUrl;
  }
  return validated;
}

function resolveTemplateSettings(
  options?: ContactTemplateRenderOptions
): ResolvedTemplateSettings {
  const invalidKeys: string[] = [];

  const hasWebsiteOverride = options?.websiteUrl !== undefined;
  const rawWebsiteUrl = hasWebsiteOverride
    ? normalizeOptionalField(options?.websiteUrl)
    : normalizeOptionalField(process.env.CONTACT_WEBSITE_URL) ||
      normalizeOptionalField(process.env.FRONTEND_URL) ||
      DEFAULT_WEBSITE_URL;

  const validatedWebsiteUrl = validateTrustedUrl(rawWebsiteUrl, {
    stripTrailingSlash: true,
  });
  if (!validatedWebsiteUrl) {
    invalidKeys.push(
      hasWebsiteOverride
        ? 'websiteUrl'
        : process.env.CONTACT_WEBSITE_URL
          ? 'CONTACT_WEBSITE_URL'
          : 'FRONTEND_URL'
    );
  }

  const safeWebsiteUrl = validatedWebsiteUrl || DEFAULT_WEBSITE_URL;

  const assetBaseUrl = resolveOptionalTrustedUrl(
    options?.assetBaseUrl,
    ['CONTACT_EMAIL_ASSET_BASE_URL', 'CONTACT_ASSET_BASE_URL'],
    safeWebsiteUrl,
    'assetBaseUrl',
    invalidKeys,
    { stripTrailingSlash: true }
  );

  const privacyPolicyUrl = resolveOptionalTrustedUrl(
    options?.privacyPolicyUrl,
    ['CONTACT_PRIVACY_POLICY_URL'],
    `${safeWebsiteUrl}/privacy-policy`,
    'privacyPolicyUrl',
    invalidKeys
  );

  const investorRelationsUrl = resolveOptionalTrustedUrl(
    options?.investorRelationsUrl,
    ['CONTACT_INVESTOR_RELATIONS_URL'],
    `${safeWebsiteUrl}/investor-relations`,
    'investorRelationsUrl',
    invalidKeys
  );

  const socialXUrl = resolveOptionalTrustedUrl(
    options?.socialXUrl,
    ['CONTACT_SOCIAL_X_URL'],
    DEFAULT_SOCIAL_URLS.x,
    'socialXUrl',
    invalidKeys
  );
  const socialLinkedinUrl = resolveOptionalTrustedUrl(
    options?.socialLinkedinUrl,
    ['CONTACT_SOCIAL_LINKEDIN_URL'],
    DEFAULT_SOCIAL_URLS.linkedin,
    'socialLinkedinUrl',
    invalidKeys
  );
  const socialFacebookUrl = resolveOptionalTrustedUrl(
    options?.socialFacebookUrl,
    ['CONTACT_SOCIAL_FACEBOOK_URL'],
    DEFAULT_SOCIAL_URLS.facebook,
    'socialFacebookUrl',
    invalidKeys
  );
  const socialInstagramUrl = resolveOptionalTrustedUrl(
    options?.socialInstagramUrl,
    ['CONTACT_SOCIAL_INSTAGRAM_URL'],
    DEFAULT_SOCIAL_URLS.instagram,
    'socialInstagramUrl',
    invalidKeys
  );
  const socialYoutubeUrl = resolveOptionalTrustedUrl(
    options?.socialYoutubeUrl,
    ['CONTACT_SOCIAL_YOUTUBE_URL'],
    DEFAULT_SOCIAL_URLS.youtube,
    'socialYoutubeUrl',
    invalidKeys
  );

  const companyName =
    options?.companyName !== undefined
      ? normalizeOptionalField(options.companyName)
      : normalizeOptionalField(process.env.CONTACT_COMPANY_NAME) || DEFAULT_COMPANY_NAME;

  const companyMailingAddress =
    options?.companyMailingAddress !== undefined
      ? normalizeOptionalField(options.companyMailingAddress)
      : normalizeOptionalField(process.env.CONTACT_COMPANY_MAILING_ADDRESS);

  return {
    websiteUrl: safeWebsiteUrl,
    assetBaseUrl,
    privacyPolicyUrl,
    investorRelationsUrl,
    socialXUrl,
    socialLinkedinUrl,
    socialFacebookUrl,
    socialInstagramUrl,
    socialYoutubeUrl,
    companyName,
    companyMailingAddress,
    invalidKeys,
  };
}

function applyFooterCompanyFormatting(
  template: string,
  companyName: string,
  companyMailingAddress: string
): string {
  if (!companyName && !companyMailingAddress) {
    return template.replace(
      /<p class="tg" style="margin:16px 0 0;font-family:Inter,Arial,sans-serif;font-size:12px;line-height:19px;font-weight:400;color:#A3A3A3;">\{\{company_name\}\}<br>\{\{company_mailing_address\}\}<\/p>/,
      ''
    );
  }
  if (!companyMailingAddress) {
    return template.replace(
      '{{company_name}}<br>{{company_mailing_address}}',
      '{{company_name}}'
    );
  }
  if (!companyName) {
    return template.replace(
      '{{company_name}}<br>{{company_mailing_address}}',
      '{{company_mailing_address}}'
    );
  }
  return template;
}

function replacePlaceholdersSinglePass(
  template: string,
  tokens: Record<string, string>
): string {
  return template.replace(PLACEHOLDER_REGEX, (match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(tokens, key)) {
      throw new Error(`Unresolved template placeholder: ${match}`);
    }
    return tokens[key];
  });
}

/**
 * Safely renders the administrator notification HTML template in a single placeholder pass.
 */
export function renderAdminNotificationTemplate(
  template: string,
  submission: ContactFormSubmission,
  options?: ContactTemplateRenderOptions
): string {
  const settings = resolveTemplateSettings(options);
  if (settings.invalidKeys.length > 0) {
    throw new Error(
      `Invalid or untrusted URL configuration: ${settings.invalidKeys.join(', ')}`
    );
  }

  const firstName = normalizeOptionalField(submission.firstName);
  const lastName = normalizeOptionalField(submission.lastName);
  const contactCompany = normalizeOptionalField(submission.companyName);
  const workEmail = normalizeOptionalField(submission.workEmail);
  const phone = normalizeOptionalField(submission.phoneNumber);
  const role = normalizeOptionalField(submission.title);
  const message = normalizeOptionalField(submission.message);
  const submittedAt = formatSubmissionTimestamp(submission.createdAt);

  const mailtoHref = buildMailtoHref(workEmail);
  const telHref = buildTelHref(phone);

  let workingTemplate = template;

  // Handle optional phone call link block cleanly.
  workingTemplate = workingTemplate.replace(
    OPTIONAL_PHONE_BLOCK_REGEX,
    (_block, innerHtml: string) => {
      if (!telHref) {
        return '';
      }
      return innerHtml.replace('href="tel:{{phone}}"', () => `href="${escapeHtml(telHref)}"`);
    }
  );

  // Handle mailto reply CTA links safely without relying on HTML text escaping alone.
  if (mailtoHref) {
    workingTemplate = workingTemplate.replace(
      /href="mailto:\{\{contact_email\}\}\?subject=Your%20DigiPowerX%20enquiry"/g,
      () => `href="${escapeHtml(mailtoHref)}"`
    );
  } else {
    workingTemplate = workingTemplate.replace(
      /<td class="act" valign="middle">[\s\S]*?<\/td>/,
      ''
    );
    if (!telHref) {
      workingTemplate = workingTemplate.replace(
        /<table role="presentation" border="0" cellpadding="0" cellspacing="0" class="act" style="margin-top:32px;"><tr>\s*<\/tr><\/table>/,
        ''
      );
    } else {
      workingTemplate = workingTemplate.replace(
        'class="act act-l" valign="middle" style="padding-left:24px;"',
        'class="act" valign="middle"'
      );
    }
  }

  workingTemplate = applyFooterCompanyFormatting(
    workingTemplate,
    settings.companyName,
    settings.companyMailingAddress
  );

  const tokens: Record<string, string> = {
    first_name: escapeHtml(firstName || EMPTY_FIELD_FALLBACK),
    last_name: escapeHtml(lastName || EMPTY_FIELD_FALLBACK),
    contact_company: escapeHtml(contactCompany || EMPTY_FIELD_FALLBACK),
    contact_email: escapeHtml(workEmail || EMPTY_FIELD_FALLBACK),
    phone: escapeHtml(phone || EMPTY_FIELD_FALLBACK),
    role: escapeHtml(role || EMPTY_FIELD_FALLBACK),
    message: message
      ? escapeHtml(message).replace(/\r?\n/g, '<br />')
      : EMPTY_FIELD_FALLBACK,
    submitted_at: escapeHtml(submittedAt || EMPTY_FIELD_FALLBACK),
    website_url: escapeHtml(settings.websiteUrl),
    asset_base_url: escapeHtml(settings.assetBaseUrl),
    privacy_policy_url: escapeHtml(settings.privacyPolicyUrl),
    social_x_url: escapeHtml(settings.socialXUrl),
    social_linkedin_url: escapeHtml(settings.socialLinkedinUrl),
    social_facebook_url: escapeHtml(settings.socialFacebookUrl),
    social_instagram_url: escapeHtml(settings.socialInstagramUrl),
    social_youtube_url: escapeHtml(settings.socialYoutubeUrl),
    company_name: escapeHtml(settings.companyName),
    company_mailing_address: escapeHtml(settings.companyMailingAddress),
  };

  return replacePlaceholdersSinglePass(workingTemplate, tokens);
}

/**
 * Safely renders the customer confirmation HTML template in a single placeholder pass.
 */
export function renderCustomerConfirmationTemplate(
  template: string,
  submission: ContactFormSubmission,
  options?: ContactTemplateRenderOptions
): string {
  const settings = resolveTemplateSettings(options);
  if (settings.invalidKeys.length > 0) {
    throw new Error(
      `Invalid or untrusted URL configuration: ${settings.invalidKeys.join(', ')}`
    );
  }

  const firstName = normalizeOptionalField(submission.firstName);
  const workingTemplate = applyFooterCompanyFormatting(
    template,
    settings.companyName,
    settings.companyMailingAddress
  );

  const tokens: Record<string, string> = {
    first_name: escapeHtml(firstName || CUSTOMER_FIRST_NAME_FALLBACK),
    website_url: escapeHtml(settings.websiteUrl),
    asset_base_url: escapeHtml(settings.assetBaseUrl),
    privacy_policy_url: escapeHtml(settings.privacyPolicyUrl),
    investor_relations_url: escapeHtml(settings.investorRelationsUrl),
    social_x_url: escapeHtml(settings.socialXUrl),
    social_linkedin_url: escapeHtml(settings.socialLinkedinUrl),
    social_facebook_url: escapeHtml(settings.socialFacebookUrl),
    social_instagram_url: escapeHtml(settings.socialInstagramUrl),
    social_youtube_url: escapeHtml(settings.socialYoutubeUrl),
    company_name: escapeHtml(settings.companyName),
    company_mailing_address: escapeHtml(settings.companyMailingAddress),
  };

  return replacePlaceholdersSinglePass(workingTemplate, tokens);
}

export class ContactFormNotificationService {
  private readonly createClient: ResendClientFactory;
  private readonly dispatchedKeys = new Set<string>();

  /**
   * The default transport is chosen by `CONTACT_EMAIL_PROVIDER`, which
   * defaults to Resend. Mailchimp Transactional is only used when that
   * variable explicitly selects it; there is no fall back in either
   * direction. Tests inject their own factory.
   */
  constructor(
    clientFactory: ResendClientFactory = (apiKey) =>
      createContactEmailClient(apiKey, {
        resendFactory: (key) => new Resend(key) as unknown as ResendEmailClient,
      })
  ) {
    this.createClient = clientFactory;
  }

  private getDedupKey(
    channel: 'admin' | 'customer',
    submission: ContactFormSubmission
  ): string | null {
    const docId = normalizeOptionalField(submission.documentId);
    if (docId) {
      return `${channel}:doc:${docId}`;
    }
    if (submission.id !== null && submission.id !== undefined) {
      const idText = String(submission.id).trim();
      if (idText) {
        return `${channel}:id:${idText}`;
      }
    }
    return null;
  }

  private markDispatched(key: string): void {
    if (this.dispatchedKeys.size >= MAX_DEDUP_CACHE_SIZE) {
      const oldestKey = this.dispatchedKeys.values().next().value;
      if (oldestKey !== undefined) {
        this.dispatchedKeys.delete(oldestKey);
      }
    }
    this.dispatchedKeys.add(key);
  }

  private resolveBaseConfig(overrides?: ContactNotificationConfig): {
    apiKey: string;
    recipients: string[];
    from: string;
    customerReplyTo?: string;
    templateSettings: ResolvedTemplateSettings;
    hasRecipient: boolean;
    invalidRecipient: boolean;
    invalidFrom: boolean;
    invalidCustomerReplyTo: boolean;
  } {
    const apiKey = (overrides?.apiKey ?? process.env.RESEND_API_KEY ?? '').trim();
    const rawTo = (
      overrides?.to ??
      process.env.CONTACT_NOTIFICATION_EMAIL ??
      ''
    ).trim();
    const from = (overrides?.from ?? process.env.CONTACT_EMAIL_FROM ?? '').trim();
    const rawCustomerReplyTo = (
      overrides?.customerReplyTo ??
      process.env.CONTACT_CUSTOMER_REPLY_TO ??
      process.env.CONTACT_REPLY_TO_EMAIL ??
      ''
    ).trim();

    const recipients = rawTo ? parseRecipients(rawTo) : [];
    const invalidRecipient = Boolean(
      rawTo && (recipients.length === 0 || recipients.some((addr) => !isValidEmail(addr)))
    );
    const invalidFrom = Boolean(from && !isValidFromAddress(from));
    const invalidCustomerReplyTo = Boolean(
      rawCustomerReplyTo && !isValidFromAddress(rawCustomerReplyTo)
    );

    const templateSettings = resolveTemplateSettings(overrides);

    return {
      apiKey,
      recipients,
      from,
      customerReplyTo:
        rawCustomerReplyTo && !invalidCustomerReplyTo ? rawCustomerReplyTo : undefined,
      templateSettings,
      hasRecipient: Boolean(rawTo),
      invalidRecipient,
      invalidFrom,
      invalidCustomerReplyTo,
    };
  }

  buildEmailHtml(
    submission: ContactFormSubmission,
    configOverrides?: ContactTemplateRenderOptions
  ): string {
    const template = loadAdminNotificationTemplate(configOverrides?.templatePath);
    return renderAdminNotificationTemplate(template, submission, configOverrides);
  }

  buildCustomerConfirmationHtml(
    submission: ContactFormSubmission,
    configOverrides?: ContactTemplateRenderOptions
  ): string {
    const template = loadCustomerConfirmationTemplate(
      configOverrides?.customerTemplatePath
    );
    return renderCustomerConfirmationTemplate(template, submission, configOverrides);
  }

  buildEmailText(
    submission: ContactFormSubmission,
    configOverrides?: ContactTemplateRenderOptions
  ): string {
    const settings = resolveTemplateSettings(configOverrides);
    const firstName = normalizeOptionalField(submission.firstName);
    const lastName = normalizeOptionalField(submission.lastName);
    const fullName =
      [firstName, lastName].filter(Boolean).join(' ') || EMPTY_FIELD_FALLBACK;
    const companyName =
      normalizeOptionalField(submission.companyName) || EMPTY_FIELD_FALLBACK;
    const workEmail =
      normalizeOptionalField(submission.workEmail) || EMPTY_FIELD_FALLBACK;
    const title = normalizeOptionalField(submission.title) || EMPTY_FIELD_FALLBACK;
    const phoneNumber =
      normalizeOptionalField(submission.phoneNumber) || EMPTY_FIELD_FALLBACK;
    const message = normalizeOptionalField(submission.message) || EMPTY_FIELD_FALLBACK;
    const submittedAt =
      formatSubmissionTimestamp(submission.createdAt) || EMPTY_FIELD_FALLBACK;

    const lines = [
      buildEmailSubject(submission),
      '',
      `${fullName} from ${companyName} has submitted the contact form on ${settings.websiteUrl}.`,
      '',
      'Contact form details:',
      `- Received: ${submittedAt}`,
      `- First name: ${firstName || EMPTY_FIELD_FALLBACK}`,
      `- Last name: ${lastName || EMPTY_FIELD_FALLBACK}`,
      `- Company: ${companyName}`,
      `- Work email: ${workEmail}`,
      `- Phone: ${phoneNumber}`,
      `- Role: ${title}`,
      '',
      'Message:',
      message,
    ];

    if (settings.companyName || settings.companyMailingAddress) {
      lines.push(
        '',
        [settings.companyName, settings.companyMailingAddress].filter(Boolean).join(' — ')
      );
    }

    lines.push(
      '',
      'Follow DigiPowerX:',
      `YouTube: ${settings.socialYoutubeUrl}`,
      `Instagram: ${settings.socialInstagramUrl}`,
      `Facebook: ${settings.socialFacebookUrl}`,
      `LinkedIn: ${settings.socialLinkedinUrl}`,
      `X: ${settings.socialXUrl}`
    );

    return lines.join('\n');
  }

  buildCustomerConfirmationText(
    submission: ContactFormSubmission,
    configOverrides?: ContactTemplateRenderOptions
  ): string {
    const settings = resolveTemplateSettings(configOverrides);
    const firstName = normalizeOptionalField(submission.firstName) || CUSTOMER_FIRST_NAME_FALLBACK;

    const lines = [
      CUSTOMER_CONFIRMATION_SUBJECT,
      '',
      `Hi ${firstName},`,
      '',
      'Thank you for contacting DigiPowerX. We have successfully received your message, and our team will review your enquiry and get back to you as soon as possible.',
      '',
      `Website: ${settings.websiteUrl}`,
    ];

    if (settings.companyName || settings.companyMailingAddress) {
      lines.push(
        '',
        [settings.companyName, settings.companyMailingAddress].filter(Boolean).join(' — ')
      );
    }

    lines.push(
      '',
      'Follow DigiPowerX:',
      `YouTube: ${settings.socialYoutubeUrl}`,
      `Instagram: ${settings.socialInstagramUrl}`,
      `Facebook: ${settings.socialFacebookUrl}`,
      `LinkedIn: ${settings.socialLinkedinUrl}`,
      `X: ${settings.socialXUrl}`
    );

    return lines.join('\n');
  }

  private async dispatchViaResend(
    channelLabel: ContactChannelLabel,
    apiKey: string,
    payload: ResendEmailSendPayload
  ): Promise<ContactNotificationSendResult> {
    contactFormLog('info', `${channelLabel} — sending`);

    try {
      const resend = this.createClient(apiKey);
      const result = await resend.emails.send(payload);

      if (result?.error) {
        const statusCode = result.error.statusCode ?? null;
        const errorName = result.error.name || 'resend_error';
        const errorMessage = result.error.message || 'Resend API returned an error';
        const isAuthFailure = statusCode === 401 || statusCode === 403;
        const category = isAuthFailure
          ? 'Resend authentication failed'
          : 'Resend rejected the request';
        const statusPart = statusCode ? ` ${statusCode}` : '';

        contactFormLog('error', `${channelLabel} — REJECTED by Resend`);
        logChannelFailure(
          channelLabel,
          `${category} (${errorName}${statusPart}): ${errorMessage}`
        );

        return {
          sent: false,
          reason: 'resend_error',
          error: errorMessage,
        };
      }

      const emailId = result?.data?.id;
      contactFormLog('info', `${channelLabel} — ACCEPTED by Resend`);
      contactFormLog('info', `${channelLabel} — Message ID: ${emailId || 'not returned'}`);

      return {
        sent: true,
        emailId,
      };
    } catch (error: any) {
      const errorMessage = error?.message || 'Unexpected Resend transport error';
      const networkCode = error?.code || error?.cause?.code;
      const isNetworkFailure =
        typeof networkCode === 'string' ||
        /fetch failed|network|timeout|socket/i.test(errorMessage);
      const category = isNetworkFailure
        ? `Network failure${networkCode ? ` (${networkCode})` : ''}`
        : 'Unexpected exception';

      logChannelFailure(channelLabel, `${category}: ${errorMessage}`);

      return {
        sent: false,
        reason: 'exception',
        error: errorMessage,
      };
    }
  }

  async sendAdminNotification(
    submission: ContactFormSubmission,
    configOverrides?: ContactNotificationConfig
  ): Promise<ContactNotificationSendResult> {
    const config = this.resolveBaseConfig(configOverrides);

    const missingKeys: string[] = [];
    if (!config.apiKey) missingKeys.push('RESEND_API_KEY');
    if (!config.hasRecipient) missingKeys.push('CONTACT_NOTIFICATION_EMAIL');
    if (!config.from) missingKeys.push('CONTACT_EMAIL_FROM');

    if (missingKeys.length > 0) {
      logChannelFailure(
        ADMIN_CHANNEL_LABEL,
        `Missing configuration (${missingKeys.join(', ')})`
      );
      return {
        sent: false,
        reason: 'missing_configuration',
        error: `Missing configuration: ${missingKeys.join(', ')}`,
      };
    }

    const invalidKeys: string[] = [];
    if (config.invalidRecipient) invalidKeys.push('CONTACT_NOTIFICATION_EMAIL');
    if (config.invalidFrom) invalidKeys.push('CONTACT_EMAIL_FROM');
    invalidKeys.push(...config.templateSettings.invalidKeys);

    if (invalidKeys.length > 0) {
      logChannelFailure(
        ADMIN_CHANNEL_LABEL,
        `Invalid configuration / invalid recipient (${invalidKeys.join(', ')})`
      );
      return {
        sent: false,
        reason: 'invalid_configuration',
        error: `Invalid configuration: ${invalidKeys.join(', ')}`,
      };
    }

    const dedupKey = this.getDedupKey('admin', submission);
    if (dedupKey && this.dispatchedKeys.has(dedupKey)) {
      contactFormLog(
        'info',
        `${ADMIN_CHANNEL_LABEL} — SKIPPED (duplicate suppressed for an already-processed submission)`
      );
      return {
        sent: false,
        reason: 'duplicate_suppressed',
        error: 'Duplicate admin notification suppressed',
      };
    }

    let html: string;
    let text: string;
    try {
      html = this.buildEmailHtml(submission, configOverrides);
      text = this.buildEmailText(submission, configOverrides);
    } catch (error: any) {
      const errorMessage =
        error?.message || 'Failed to render Contact-Form admin email template';
      logChannelFailure(
        ADMIN_CHANNEL_LABEL,
        `Template loading/rendering failure: ${errorMessage}`
      );
      return {
        sent: false,
        reason: 'template_error',
        error: errorMessage,
      };
    }

    if (dedupKey) {
      this.markDispatched(dedupKey);
    }

    const workEmail = normalizeOptionalField(submission.workEmail);
    const payload: ResendEmailSendPayload = {
      from: config.from,
      to: config.recipients.length === 1 ? config.recipients[0] : config.recipients,
      subject: buildEmailSubject(submission),
      html,
      text,
      ...(workEmail && isValidEmail(workEmail) ? { replyTo: workEmail } : {}),
    };

    return this.dispatchViaResend(ADMIN_CHANNEL_LABEL, config.apiKey, payload);
  }

  async sendCustomerConfirmation(
    submission: ContactFormSubmission,
    configOverrides?: ContactNotificationConfig
  ): Promise<ContactNotificationSendResult> {
    const config = this.resolveBaseConfig(configOverrides);

    const missingKeys: string[] = [];
    if (!config.apiKey) missingKeys.push('RESEND_API_KEY');
    if (!config.from) missingKeys.push('CONTACT_EMAIL_FROM');

    if (missingKeys.length > 0) {
      logChannelFailure(
        CUSTOMER_CHANNEL_LABEL,
        `Missing configuration (${missingKeys.join(', ')})`
      );
      return {
        sent: false,
        reason: 'missing_configuration',
        error: `Missing configuration: ${missingKeys.join(', ')}`,
      };
    }

    const invalidKeys: string[] = [];
    if (config.invalidFrom) invalidKeys.push('CONTACT_EMAIL_FROM');
    if (config.invalidCustomerReplyTo) invalidKeys.push('CONTACT_CUSTOMER_REPLY_TO');
    invalidKeys.push(...config.templateSettings.invalidKeys);

    if (invalidKeys.length > 0) {
      logChannelFailure(
        CUSTOMER_CHANNEL_LABEL,
        `Invalid configuration (${invalidKeys.join(', ')})`
      );
      return {
        sent: false,
        reason: 'invalid_configuration',
        error: `Invalid configuration: ${invalidKeys.join(', ')}`,
      };
    }

    const customerEmail = normalizeOptionalField(submission.workEmail);
    if (!customerEmail) {
      logChannelFailure(
        CUSTOMER_CHANNEL_LABEL,
        'Invalid recipient: submission has no workEmail address',
        'warn'
      );
      return {
        sent: false,
        reason: 'missing_customer_email',
        error: 'Submission has no workEmail address',
      };
    }

    if (!isValidEmail(customerEmail)) {
      logChannelFailure(
        CUSTOMER_CHANNEL_LABEL,
        'Invalid recipient: submitted workEmail is not a valid email address',
        'warn'
      );
      return {
        sent: false,
        reason: 'invalid_customer_email',
        error: 'Invalid customer email address',
      };
    }

    const dedupKey = this.getDedupKey('customer', submission);
    if (dedupKey && this.dispatchedKeys.has(dedupKey)) {
      contactFormLog(
        'info',
        `${CUSTOMER_CHANNEL_LABEL} — SKIPPED (duplicate suppressed for an already-processed submission)`
      );
      return {
        sent: false,
        reason: 'duplicate_suppressed',
        error: 'Duplicate customer confirmation suppressed',
      };
    }

    let html: string;
    let text: string;
    try {
      html = this.buildCustomerConfirmationHtml(submission, configOverrides);
      text = this.buildCustomerConfirmationText(submission, configOverrides);
    } catch (error: any) {
      const errorMessage =
        error?.message || 'Failed to render Contact-Form customer confirmation template';
      logChannelFailure(
        CUSTOMER_CHANNEL_LABEL,
        `Template loading/rendering failure: ${errorMessage}`
      );
      return {
        sent: false,
        reason: 'template_error',
        error: errorMessage,
      };
    }

    if (dedupKey) {
      this.markDispatched(dedupKey);
    }

    const payload: ResendEmailSendPayload = {
      from: config.from,
      to: customerEmail,
      subject: CUSTOMER_CONFIRMATION_SUBJECT,
      html,
      text,
      ...(config.customerReplyTo ? { replyTo: config.customerReplyTo } : {}),
    };

    return this.dispatchViaResend(CUSTOMER_CHANNEL_LABEL, config.apiKey, payload);
  }

  /**
   * Sends both the administrator notification and customer confirmation independently.
   * A failure in one never blocks or invalidates the other.
   */
  async sendSubmissionNotifications(
    submission: ContactFormSubmission,
    configOverrides?: ContactNotificationConfig
  ): Promise<ContactDualNotificationResult> {
    const [adminSettled, customerSettled] = await Promise.allSettled([
      this.sendAdminNotification(submission, configOverrides),
      this.sendCustomerConfirmation(submission, configOverrides),
    ]);

    const admin: ContactNotificationSendResult =
      adminSettled.status === 'fulfilled'
        ? adminSettled.value
        : {
            sent: false,
            reason: 'exception',
            error:
              (adminSettled.reason as Error)?.message ||
              'Unexpected error sending admin notification',
          };

    const customer: ContactNotificationSendResult =
      customerSettled.status === 'fulfilled'
        ? customerSettled.value
        : {
            sent: false,
            reason: 'exception',
            error:
              (customerSettled.reason as Error)?.message ||
              'Unexpected error sending customer confirmation',
          };

    return { admin, customer };
  }
}

export const contactFormNotificationService =
  new ContactFormNotificationService();

export default () => contactFormNotificationService;
