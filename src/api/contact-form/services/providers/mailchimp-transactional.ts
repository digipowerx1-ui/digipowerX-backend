/**
 * Mailchimp Transactional (Mandrill) provider adapter for Contact Form email.
 *
 * PREPARATION PHASE — this provider is implemented and tested but is NOT active.
 * Resend remains the default Contact Form transport. Activation requires a
 * Transactional API key and an authenticated sending domain; see the
 * `CONTACT_EMAIL_PROVIDER` notes below.
 *
 * Design
 * ------
 * The adapter deliberately implements the SAME transport interface the Contact
 * Form notification service already injects (`emails.send(payload)` returning
 * `{ data, error }`). Nothing above the transport — templates, rendering,
 * escaping, recipient selection, the three duplicate-prevention layers or the
 * per-channel dispatch guard — needs to change to switch providers.
 *
 * Two behaviours of the official SDK make a careful adapter necessary:
 *
 *  1. `@mailchimp/mailchimp_transactional` NEVER throws and never rejects. Its
 *     ApiClient ends with `.catch(error => error)`, so an authentication
 *     failure, a rate limit, a 5xx or a socket timeout all arrive as a
 *     *resolved* AxiosError object. Treating the resolved value as success
 *     would silently report failed sends as accepted, so every response is
 *     shape-checked before it is trusted.
 *
 *  2. The SDK's default request timeout is 300 seconds. That is far too long
 *     for a request made inside a Strapi lifecycle, so the adapter sets its own
 *     timeout on the per-client `requestConfig` (which axios applies per
 *     request) rather than mutating the SDK's shared axios instance.
 *
 * Mandrill reports per-recipient status rather than a single result. The
 * statuses are mapped as follows, and `queued`/`scheduled` are explicitly NOT
 * treated as delivery:
 *
 *   sent      -> accepted by the provider, handed to the recipient's server
 *   queued    -> accepted by the provider, not yet attempted
 *   scheduled -> accepted by the provider, deferred to a future time
 *   rejected  -> refused by the provider (suppression list, spam, bounce...)
 *   invalid   -> refused by the provider (malformed recipient address)
 */

import mailchimpTransactionalFactory from '@mailchimp/mailchimp_transactional';

import type {
  ResendEmailClient,
  ResendEmailSendPayload,
} from '../contact-form-notification';

/** Contact Form email providers this backend knows how to construct. */
export const CONTACT_EMAIL_PROVIDERS = ['resend', 'mailchimp_transactional'] as const;
export type ContactEmailProvider = (typeof CONTACT_EMAIL_PROVIDERS)[number];

/** Resend stays the default until the migration is explicitly approved. */
export const DEFAULT_CONTACT_EMAIL_PROVIDER: ContactEmailProvider = 'resend';

/** Per-recipient status values Mandrill can report. */
export const MANDRILL_STATUSES = [
  'sent',
  'queued',
  'scheduled',
  'rejected',
  'invalid',
] as const;
export type MandrillStatus = (typeof MANDRILL_STATUSES)[number];

/** Statuses that mean the provider took responsibility for the message. */
const ACCEPTED_STATUSES: readonly MandrillStatus[] = ['sent', 'queued', 'scheduled'];

/** Default request timeout. Overridable so tests can assert on it. */
export const DEFAULT_TRANSACTIONAL_TIMEOUT_MS = 15000;

export interface MandrillRecipientResult {
  email?: string;
  status?: string;
  _id?: string;
  reject_reason?: string | null;
}

/** Transport response shape, compatible with the existing Resend client contract. */
export interface ContactEmailSendResponse {
  data?: { id?: string; status?: MandrillStatus } | null;
  error?: {
    message?: string;
    name?: string;
    statusCode?: number | null;
  } | null;
}

export interface ContactEmailClient {
  emails: {
    send: (payload: ResendEmailSendPayload) => Promise<ContactEmailSendResponse>;
  };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface MailchimpTransactionalConfig {
  apiKey: string;
  fromEmail: string;
  fromName: string;
  replyTo: string;
  /** Names of required variables that are absent or blank. */
  missingKeys: string[];
  /** True when every required variable is present. */
  isConfigured: boolean;
}

function readEnv(name: string): string {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Reads the Transactional configuration from the environment.
 *
 * Never returns, logs or throws the key itself — only whether it is present.
 */
export function resolveMailchimpTransactionalConfig(
  overrides?: Partial<Omit<MailchimpTransactionalConfig, 'missingKeys' | 'isConfigured'>>
): MailchimpTransactionalConfig {
  const apiKey = overrides?.apiKey ?? readEnv('MAILCHIMP_TRANSACTIONAL_API_KEY');
  const fromEmail =
    overrides?.fromEmail ?? readEnv('MAILCHIMP_TRANSACTIONAL_FROM_EMAIL');
  const fromName = overrides?.fromName ?? readEnv('MAILCHIMP_TRANSACTIONAL_FROM_NAME');
  const replyTo = overrides?.replyTo ?? readEnv('MAILCHIMP_TRANSACTIONAL_REPLY_TO');

  const missingKeys: string[] = [];
  if (!apiKey) missingKeys.push('MAILCHIMP_TRANSACTIONAL_API_KEY');
  if (!fromEmail) missingKeys.push('MAILCHIMP_TRANSACTIONAL_FROM_EMAIL');

  return {
    apiKey,
    fromEmail,
    fromName,
    replyTo,
    missingKeys,
    isConfigured: missingKeys.length === 0,
  };
}

/**
 * Resolves the configured provider.
 *
 * Defaults to Resend. An unrecognised value is a hard error rather than a
 * silent fall back to the default, so a typo can never quietly change which
 * provider sends customer email.
 */
export function resolveContactEmailProvider(
  rawValue?: string
): ContactEmailProvider {
  const value = (rawValue ?? readEnv('CONTACT_EMAIL_PROVIDER')).toLowerCase();
  if (!value) {
    return DEFAULT_CONTACT_EMAIL_PROVIDER;
  }
  const normalized = value.replace(/[\s-]+/g, '_');
  if ((CONTACT_EMAIL_PROVIDERS as readonly string[]).includes(normalized)) {
    return normalized as ContactEmailProvider;
  }
  throw new Error(
    `Unknown CONTACT_EMAIL_PROVIDER "${rawValue ?? value}". Expected one of: ${CONTACT_EMAIL_PROVIDERS.join(', ')}.`
  );
}

// ---------------------------------------------------------------------------
// Payload translation
// ---------------------------------------------------------------------------

/** Splits `"Name <user@example.com>"` into its parts. */
export function parseFromAddress(from: string): {
  email: string;
  name: string;
} {
  const trimmed = (from || '').trim();
  const match = /^\s*(.*?)\s*<\s*([^<>\s]+)\s*>\s*$/.exec(trimmed);
  if (match) {
    return { name: match[1].replace(/^"|"$/g, '').trim(), email: match[2] };
  }
  return { email: trimmed, name: '' };
}

function toRecipientList(to: string | string[]): Array<{ email: string; type: 'to' }> {
  const list = Array.isArray(to) ? to : [to];
  return list
    .map((address) => (typeof address === 'string' ? address.trim() : ''))
    .filter((address) => address.length > 0)
    .map((address) => ({ email: address, type: 'to' as const }));
}

/** Builds the Mandrill `messages.send` body from the shared transport payload. */
export function buildMandrillMessage(
  payload: ResendEmailSendPayload,
  config: Pick<MailchimpTransactionalConfig, 'fromEmail' | 'fromName' | 'replyTo'>
): Record<string, unknown> {
  const parsed = parseFromAddress(payload.from);
  const fromEmail = parsed.email || config.fromEmail;
  const fromName = parsed.name || config.fromName || undefined;

  // A per-message reply-to always wins over the configured default.
  const replyTo = payload.replyTo?.trim() || config.replyTo || '';

  const message: Record<string, unknown> = {
    from_email: fromEmail,
    subject: payload.subject,
    html: payload.html,
    text: payload.text,
    to: toRecipientList(payload.to),
    // Each Contact Form email goes to exactly one party; never expose
    // recipients to one another.
    preserve_recipients: false,
    track_opens: false,
    track_clicks: false,
  };

  if (fromName) {
    message.from_name = fromName;
  }
  if (replyTo) {
    message.headers = { 'Reply-To': replyTo };
  }

  return message;
}

// ---------------------------------------------------------------------------
// Response mapping
// ---------------------------------------------------------------------------

function describeHttpStatus(status: number | null): string {
  if (status === 401 || status === 403) return 'authentication failed';
  if (status === 429) return 'rate limited';
  if (status !== null && status >= 500) return 'provider unavailable';
  return 'request rejected';
}

/**
 * Converts whatever the SDK resolved with into the transport contract.
 *
 * Handles four distinct cases, because the SDK resolves with all of them:
 * a per-recipient array, a Mandrill error body, an AxiosError, and anything
 * unexpected.
 */
export function mapMandrillResponse(response: unknown): ContactEmailSendResponse {
  // ---- 1. the expected success shape: an array of per-recipient results ----
  if (Array.isArray(response)) {
    if (response.length === 0) {
      return {
        error: {
          message: 'Mailchimp Transactional returned no recipient results',
          name: 'empty_response',
          statusCode: null,
        },
      };
    }

    const first = response[0] as MandrillRecipientResult;
    const status = String(first?.status || '').toLowerCase() as MandrillStatus;

    if (ACCEPTED_STATUSES.includes(status)) {
      return { data: { id: first?._id, status } };
    }

    if (status === 'rejected' || status === 'invalid') {
      const reason = first?.reject_reason ? ` (${first.reject_reason})` : '';
      return {
        error: {
          message:
            status === 'invalid'
              ? `Recipient address was rejected as invalid${reason}`
              : `Message was rejected by Mailchimp Transactional${reason}`,
          name: status,
          statusCode: null,
        },
      };
    }

    return {
      error: {
        message: `Unexpected Mailchimp Transactional status "${first?.status ?? 'none'}"`,
        name: 'unexpected_status',
        statusCode: null,
      },
    };
  }

  // ---- 2 & 3. error objects, which the SDK RESOLVES with rather than throws --
  if (response && typeof response === 'object') {
    const candidate = response as Record<string, any>;

    // An AxiosError carrying an HTTP response.
    const httpStatus: number | null =
      typeof candidate?.response?.status === 'number'
        ? candidate.response.status
        : null;
    const body = candidate?.response?.data;

    if (httpStatus !== null || candidate?.isAxiosError === true) {
      // Mandrill error bodies look like { status, code, name, message }.
      const bodyName = typeof body?.name === 'string' ? body.name : null;
      const bodyMessage = typeof body?.message === 'string' ? body.message : null;
      const networkCode =
        typeof candidate?.code === 'string' ? candidate.code : null;

      if (httpStatus === null && networkCode) {
        const isTimeout =
          networkCode === 'ECONNABORTED' || networkCode === 'ETIMEDOUT';
        return {
          error: {
            message: isTimeout
              ? `Mailchimp Transactional request timed out (${networkCode})`
              : `Network failure contacting Mailchimp Transactional (${networkCode})`,
            name: networkCode,
            statusCode: null,
          },
        };
      }

      return {
        error: {
          message:
            bodyMessage ||
            candidate?.message ||
            `Mailchimp Transactional ${describeHttpStatus(httpStatus)}`,
          name: bodyName || describeHttpStatus(httpStatus).replace(/\s+/g, '_'),
          statusCode: httpStatus,
        },
      };
    }

    // A bare Mandrill error body, returned without an HTTP wrapper.
    if (candidate?.status === 'error') {
      return {
        error: {
          message:
            typeof candidate.message === 'string'
              ? candidate.message
              : 'Mailchimp Transactional returned an error',
          name: typeof candidate.name === 'string' ? candidate.name : 'mandrill_error',
          statusCode:
            typeof candidate.code === 'number' && candidate.code >= 0
              ? candidate.code
              : null,
        },
      };
    }

    // An Error instance that did escape.
    if (candidate instanceof Error) {
      return {
        error: {
          message: candidate.message || 'Mailchimp Transactional transport error',
          name: candidate.name || 'exception',
          statusCode: null,
        },
      };
    }
  }

  // ---- 4. anything else -----------------------------------------------------
  return {
    error: {
      message: 'Unexpected response from Mailchimp Transactional',
      name: 'unexpected_response',
      statusCode: null,
    },
  };
}

// ---------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------

/** Minimal surface the adapter needs from the SDK, so tests can substitute it. */
export interface MandrillLike {
  messages: {
    send: (body: { message: Record<string, unknown> }) => Promise<unknown>;
  };
  requestConfig?: Record<string, unknown>;
}

export type MandrillFactory = (apiKey: string) => MandrillLike;

export interface CreateTransactionalClientOptions {
  config?: Partial<MailchimpTransactionalConfig>;
  /** Substitutes the SDK. Tests use this; production leaves it unset. */
  factory?: MandrillFactory;
  timeoutMs?: number;
}

/**
 * Builds a Contact Form transport backed by Mailchimp Transactional.
 *
 * Throws when required configuration is absent, so a misconfigured deployment
 * fails loudly instead of quietly sending nothing.
 */
export function createMailchimpTransactionalClient(
  apiKey?: string,
  options?: CreateTransactionalClientOptions
): ContactEmailClient {
  const config = resolveMailchimpTransactionalConfig({
    ...(apiKey ? { apiKey } : {}),
    ...options?.config,
  });

  if (!config.isConfigured) {
    throw new Error(
      `Mailchimp Transactional is not configured. Missing: ${config.missingKeys.join(', ')}.`
    );
  }

  const factory: MandrillFactory =
    options?.factory ??
    ((key: string) =>
      (mailchimpTransactionalFactory as unknown as MandrillFactory)(key));

  const client = factory(config.apiKey);

  // Replace the SDK's 300-second default with something appropriate for a
  // request made inside a lifecycle hook. Setting it on the per-client
  // requestConfig avoids mutating the SDK's shared axios instance.
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TRANSACTIONAL_TIMEOUT_MS;
  if (client && typeof client === 'object') {
    client.requestConfig = { ...(client.requestConfig ?? {}), timeout: timeoutMs };
  }

  return {
    emails: {
      async send(payload: ResendEmailSendPayload): Promise<ContactEmailSendResponse> {
        const message = buildMandrillMessage(payload, config);
        try {
          const response = await client.messages.send({ message });
          return mapMandrillResponse(response);
        } catch (error: any) {
          // The SDK is not expected to reject, but never trust that.
          return mapMandrillResponse(error);
        }
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Provider selection
// ---------------------------------------------------------------------------

export interface CreateContactEmailClientOptions
  extends CreateTransactionalClientOptions {
  provider?: ContactEmailProvider;
  /** Builds the Resend client. Injected so this module need not import Resend. */
  resendFactory: (apiKey: string) => ResendEmailClient;
}

/**
 * Chooses the Contact Form transport.
 *
 * Resend is the default and remains active until `CONTACT_EMAIL_PROVIDER` is
 * explicitly set to `mailchimp_transactional`. There is no fall back in either
 * direction: selecting Transactional without configuration throws.
 */
export function createContactEmailClient(
  apiKey: string,
  options: CreateContactEmailClientOptions
): ResendEmailClient {
  const provider = options.provider ?? resolveContactEmailProvider();

  if (provider === 'mailchimp_transactional') {
    return createMailchimpTransactionalClient(
      undefined,
      options
    ) as unknown as ResendEmailClient;
  }

  return options.resendFactory(apiKey);
}
