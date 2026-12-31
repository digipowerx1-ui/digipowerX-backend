/**
 * contact-form lifecycles
 *
 * Single, authoritative trigger for Contact-Form notifications.
 *
 * Why here and not in the API controller: the content-API controller
 * (`POST /api/contact-forms`) is only one of several write paths. The admin
 * Content Manager writes through `/content-manager/...` straight to the
 * Document Service and never touches `api::contact-form.contact-form`'s
 * controller, so a controller-level hook silently misses those submissions.
 * A database lifecycle sits underneath every path, so it fires once for the
 * public API, for Content Manager, and for programmatic creates alike.
 *
 * Duplicate protection runs in three layers, two of which survive a restart:
 *
 *   1. `inFlightDocumentIds` — an in-memory claim that serialises concurrent
 *      lifecycle events for the same document inside one process.
 *   2. A persisted "notified" record in Strapi's core store, written BEFORE
 *      the emails are dispatched. This makes notification at-most-once per
 *      document and keeps it that way across restarts, because the record
 *      outlives the process.
 *   3. A database row-count check. Strapi v5 draft & publish stores one row
 *      per document version, so creating and publishing fires `afterCreate`
 *      twice for the same `documentId`. Notifications are dispatched only for
 *      the FIRST row of a document, which also means a historical draft that
 *      gets published today is never notified retroactively.
 *
 * Layer 2 is deliberately written before sending rather than after: for email,
 * losing one notification to a mid-dispatch crash is preferable to sending a
 * stranger two copies on the next retry.
 */

import type { Core } from '@strapi/strapi';
import {
  contactFormLog,
  contactFormNotificationService,
  sanitizeLogText,
  type ContactDualNotificationResult,
  type ContactFormNotificationService,
  type ContactFormSubmission,
} from '../../services/contact-form-notification';
import { contactAudienceService } from '../../services/contact-form-audience';

const UID = 'api::contact-form.contact-form';
const STORE_NAME = 'contact-form-notifications';
const STORE_KEY_PREFIX = 'notified_';

/** Serialises concurrent `afterCreate` events for the same document. */
const inFlightDocumentIds = new Set<string>();
/** Fast path in front of the persisted record; never the only protection. */
const notifiedDocumentIds = new Set<string>();
const MAX_TRACKED_DOCUMENT_IDS = 10_000;

type SubmissionSource = 'public API' | 'Content Manager' | 'internal';

interface LifecycleEvent {
  result?: Record<string, any>;
  params?: Record<string, any>;
}

interface NotificationRecord {
  documentId: string;
  claimedAt: string;
  source?: SubmissionSource;
  admin?: { sent: boolean; emailId?: string; reason?: string };
  customer?: { sent: boolean; emailId?: string; reason?: string };
}

function getStrapi(): Core.Strapi | undefined {
  return (globalThis as { strapi?: Core.Strapi }).strapi;
}

function remember(set: Set<string>, value: string): void {
  if (set.size >= MAX_TRACKED_DOCUMENT_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(value);
}

function getNotificationStore(strapi?: Core.Strapi) {
  if (!strapi || typeof strapi.store !== 'function') {
    return null;
  }
  try {
    return strapi.store({ type: 'core', name: STORE_NAME });
  } catch {
    return null;
  }
}

/** Reads the persisted "already notified" record, if the store is available. */
async function readNotificationRecord(
  strapi: Core.Strapi | undefined,
  documentId: string
): Promise<NotificationRecord | null> {
  const store = getNotificationStore(strapi);
  if (!store) {
    return null;
  }
  try {
    const record = await store.get({ key: `${STORE_KEY_PREFIX}${documentId}` });
    return (record as NotificationRecord | null) ?? null;
  } catch (error: any) {
    contactFormLog(
      'warn',
      `Could not read the persisted notification record — Error: ${sanitizeLogText(
        error?.message || error
      )}`
    );
    return null;
  }
}

/** Persists the record. Returns false when the store is unavailable. */
async function writeNotificationRecord(
  strapi: Core.Strapi | undefined,
  record: NotificationRecord
): Promise<boolean> {
  const store = getNotificationStore(strapi);
  if (!store) {
    return false;
  }
  try {
    await store.set({ key: `${STORE_KEY_PREFIX}${record.documentId}`, value: record });
    return true;
  } catch (error: any) {
    contactFormLog(
      'warn',
      `Could not persist the notification record — Error: ${sanitizeLogText(
        error?.message || error
      )}`
    );
    return false;
  }
}

/**
 * Derives the submission source from the active HTTP request, so the terminal
 * log says whether the entry arrived from the website form or the admin panel.
 */
export function resolveSubmissionSource(strapi?: Core.Strapi): SubmissionSource {
  try {
    const requestUrl = strapi?.requestContext?.get()?.request?.url;
    if (typeof requestUrl === 'string') {
      if (requestUrl.startsWith('/content-manager')) {
        return 'Content Manager';
      }
      if (requestUrl.startsWith('/api/')) {
        return 'public API';
      }
    }
  } catch {
    // No active request context (seed scripts, console, tests) — fall through.
  }

  return 'internal';
}

/**
 * True when `rowId` is the first stored row for `documentId`, i.e. this event is
 * a brand-new submission rather than a publish/clone of an existing document.
 */
async function isFirstRowForDocument(
  strapi: Core.Strapi,
  documentId: string,
  rowId: unknown
): Promise<boolean> {
  if (typeof strapi.db?.query !== 'function') {
    return true;
  }

  const siblings = await strapi.db.query(UID).count({
    where: {
      documentId,
      ...(rowId === null || rowId === undefined ? {} : { id: { $ne: rowId } }),
    },
  });

  return siblings === 0;
}

function toSubmission(row: Record<string, any>): ContactFormSubmission {
  return {
    id: row.id,
    documentId: row.documentId,
    firstName: row.firstName,
    lastName: row.lastName,
    companyName: row.companyName,
    workEmail: row.workEmail,
    title: row.title,
    phoneNumber: row.phoneNumber,
    message: row.message,
    createdAt: row.createdAt,
  };
}

function resolveNotificationService(
  strapi?: Core.Strapi
): ContactFormNotificationService {
  const registered = strapi?.service?.(
    `${UID}-notification` as any
  ) as ContactFormNotificationService | undefined;

  return registered &&
    typeof registered.sendSubmissionNotifications === 'function'
    ? registered
    : contactFormNotificationService;
}

export default {
  async afterCreate(event: LifecycleEvent): Promise<void> {
    const strapi = getStrapi();
    const row = event?.result;

    if (!row) {
      return;
    }

    const documentId =
      typeof row.documentId === 'string' && row.documentId.trim()
        ? row.documentId.trim()
        : null;
    const entryId = row.id ?? null;
    const trackingKey = documentId ?? (entryId !== null ? `id:${entryId}` : null);
    let claimed = false;

    try {
      // --- Layer 1: in-process claim (concurrent lifecycle events) ------------
      if (trackingKey && inFlightDocumentIds.has(trackingKey)) {
        contactFormLog(
          'info',
          `Notification skipped — ID: ${entryId ?? 'unknown'} — reason: a notification for this submission is already in flight`
        );
        return;
      }

      if (trackingKey && notifiedDocumentIds.has(trackingKey)) {
        contactFormLog(
          'info',
          `Notification skipped — ID: ${entryId ?? 'unknown'} — reason: already notified for this submission`
        );
        return;
      }

      // --- Layer 2: persisted record (survives restarts) ----------------------
      if (documentId) {
        const persisted = await readNotificationRecord(strapi, documentId);
        if (persisted) {
          remember(notifiedDocumentIds, documentId);
          contactFormLog(
            'info',
            `Notification skipped — ID: ${entryId ?? 'unknown'} — reason: persisted notification record exists (claimed ${
              persisted.claimedAt || 'unknown'
            })`
          );
          return;
        }
      }

      // --- Layer 3: draft/published duplication and historical records --------
      if (strapi && documentId) {
        const isNewSubmission = await isFirstRowForDocument(strapi, documentId, entryId);
        if (!isNewSubmission) {
          contactFormLog(
            'info',
            `Notification skipped — ID: ${entryId ?? 'unknown'} — reason: publish/version of an existing submission`
          );
          return;
        }
      }

      const source = resolveSubmissionSource(strapi);

      // Claim before dispatching, so a crash mid-send cannot double-send later.
      if (trackingKey) {
        inFlightDocumentIds.add(trackingKey);
        claimed = true;
        remember(notifiedDocumentIds, trackingKey);
      }

      let persistedClaim = false;
      if (documentId) {
        persistedClaim = await writeNotificationRecord(strapi, {
          documentId,
          claimedAt: new Date().toISOString(),
          source,
        });
        if (!persistedClaim) {
          contactFormLog(
            'warn',
            `Persistent duplicate protection unavailable — ID: ${
              entryId ?? 'unknown'
            } — falling back to in-process protection only`
          );
        }
      }

      // --- Save-first confirmation --------------------------------------------
      contactFormLog('info', `Submission received — source: ${source}`);
      contactFormLog(
        'info',
        `Entry saved successfully — ID: ${entryId ?? 'unknown'}${
          documentId ? ` (documentId: ${documentId})` : ''
        }`
      );

      // --- Notifications (independent, never roll back the saved entry) --------
      const notificationService = resolveNotificationService(strapi);
      const results: ContactDualNotificationResult =
        await notificationService.sendSubmissionNotifications(toSubmission(row));

      const summarize = (outcome: { sent: boolean; reason?: string }) =>
        outcome.sent ? 'accepted' : `not sent (${outcome.reason || 'unknown'})`;

      contactFormLog(
        results.admin.sent && results.customer.sent ? 'info' : 'warn',
        `Notification summary — ID: ${entryId ?? 'unknown'} — admin: ${summarize(
          results.admin
        )}, customer: ${summarize(results.customer)}`
      );

      // Record the outcome for auditing; the claim above already prevents resends.
      if (documentId && persistedClaim) {
        await writeNotificationRecord(strapi, {
          documentId,
          claimedAt: new Date().toISOString(),
          source,
          admin: {
            sent: results.admin.sent,
            emailId: results.admin.emailId,
            reason: results.admin.reason,
          },
          customer: {
            sent: results.customer.sent,
            emailId: results.customer.emailId,
            reason: results.customer.reason,
          },
        });
      }
      // --- Dedicated marketing audience (separate concern, same trigger) ------
      // The operational thank-you above has already been dispatched through
      // Resend and does not depend on this step. Adding the contact to the
      // "DigipowerX Contacts" audience is a MARKETING action: it runs only with
      // explicit consent and only while MAILCHIMP_CONTACTS_AUTOMATION_ENABLED
      // is true, and both of those are checked inside the service. Its own
      // try/catch keeps an audience problem away from the saved entry and the
      // emails. No second lifecycle hook is introduced.
      try {
        const audienceResult = await contactAudienceService.syncContact({
          strapi,
          submission: toSubmission(row),
        });
        contactFormLog(
          'info',
          `Marketing audience — ID: ${entryId ?? 'unknown'} — ${
            audienceResult.contactUpserted
              ? `contact upserted (status: ${audienceResult.memberStatus || 'unknown'})`
              : `no audience operation (${audienceResult.reason})`
          }`
        );
      } catch (audienceError: any) {
        contactFormLog(
          'error',
          `Marketing audience step raised an unexpected exception — ID: ${
            entryId ?? 'unknown'
          } — Error: ${sanitizeLogText(audienceError?.message || audienceError)}`
        );
      }
    } catch (error: any) {
      // The entry is already persisted; a notification problem must never bubble
      // up into the create transaction.
      contactFormLog(
        'error',
        `Notification dispatch raised an unexpected exception — ID: ${
          entryId ?? 'unknown'
        } — Error: ${sanitizeLogText(error?.message || error)}`
      );
      contactFormLog(
        'info',
        `Entry remains saved — ID: ${entryId ?? 'unknown'} — the submission was not rolled back`
      );
    } finally {
      if (claimed && trackingKey) {
        inFlightDocumentIds.delete(trackingKey);
      }
    }
  },

  async afterUpdate(event: LifecycleEvent): Promise<void> {
    // Updates and publishes deliberately send nothing: a Contact-Form submission
    // is notified exactly once, when it first arrives.
    const entryId = event?.result?.id ?? 'unknown';
    contactFormLog(
      'info',
      `Entry updated — ID: ${entryId} — no notification sent (notifications fire once per submission)`
    );
  },
};
