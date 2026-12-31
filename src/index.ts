import { AsyncLocalStorage } from 'async_hooks';
import type { Core } from '@strapi/strapi';
import { mailchimpService, PRESS_RELEASE_EMAIL_ENABLED } from './services/mailchimp';
import {
  emailAlertConfirmationService,
  selectedCategoriesFromRecord,
} from './api/email-alert/services/email-alert-confirmation';
import { careerNotificationService } from './services/careerNotification';

function logPressReleaseEmailDisabled(
  title: string | null | undefined,
  action: 'Created' | 'Published' | 'Updated'
) {
  const pressReleaseTitle = title?.trim() || 'Untitled Press Release';
  console.info(
    [
      '[ DigiPowerX | PRESS RELEASE EMAIL DISABLED ]',
      '',
      `Press Release: ${pressReleaseTitle}`,
      `Action: ${action}`,
      'Mailchimp Campaign: NOT SENT',
      'Status: Automatic Press Release email distribution is temporarily disabled.',
    ].join('\n')
  );
}

export default {
  /**
   * An asynchronous register function that runs before
   * your application is initialized.
   *
   * This gives you an opportunity to extend code.
   */
  register({ strapi }: { strapi: Core.Strapi }) {
    // Register lifecycle hooks for sec-filing
    strapi.db.lifecycles.subscribe({
      models: ['api::sec-filing.sec-filing'],
      async afterCreate(event) {
        const { result } = event;
        console.log('📄 New SEC Filing created:', result.documentId);

        // Only send email if the document is published
        if (result.publishedAt) {
          try {
            const completeEntry: any = await strapi.entityService.findOne(
              'api::sec-filing.sec-filing',
              result.id,
              { populate: ['pdf_file'] }
            );
            await mailchimpService.sendCampaign('sec-filing', completeEntry);
          } catch (error) {
            console.error('Failed to send Mailchimp campaign for SEC filing:', error);
          }
        }
      },
      async afterUpdate(event) {
        const { result } = event;
        console.log('📄 SEC Filing updated:', result.documentId);

        // Send email when document is published (transitioned from draft to published)
        if (result.publishedAt && event.params?.data?.publishedAt) {
          try {
            const completeEntry: any = await strapi.entityService.findOne(
              'api::sec-filing.sec-filing',
              result.id,
              { populate: ['pdf_file'] }
            );
            await mailchimpService.sendCampaign('sec-filing', completeEntry);
          } catch (error) {
            console.error('Failed to send Mailchimp campaign for SEC filing:', error);
          }
        }
      },
    });

    // Track Press Release publish/send state per Strapi instance to prevent duplicate campaigns
    const pressReleasePublishContext = new AsyncLocalStorage<{
      documentId?: string;
      isRepublish: boolean;
    }>();
    const inFlightPressReleaseDocumentIds = new Set<string>();
    const sentPressReleaseDocumentIds = new Set<string>();
    const knownPublishedPressReleaseDocumentIds = new Set<string>();

    const getPressReleaseDocKey = (entry: any): string | null => {
      if (entry?.documentId) return String(entry.documentId);
      if (entry?.id != null) return String(entry.id);
      return null;
    };

    const getPressReleaseCampaignStore = () => {
      if (typeof strapi.store !== 'function') {
        return null;
      }
      return strapi.store({ type: 'core', name: 'press-release-mailchimp' });
    };

    const getPersistedCampaignRecord = async (docKey: string) => {
      const store = getPressReleaseCampaignStore();
      if (!store) return null;
      try {
        return await store.get({ key: `sent_${docKey}` });
      } catch (error) {
        console.warn(
          `⚠️ Unable to read persisted Press Release campaign state for ${docKey}:`,
          error
        );
        return null;
      }
    };

    const persistCampaignSentRecord = async (
      docKey: string,
      campaignId?: string
    ) => {
      const store = getPressReleaseCampaignStore();
      if (!store) return;
      try {
        await store.set({
          key: `sent_${docKey}`,
          value: {
            documentId: docKey,
            campaignId: campaignId || null,
            sentAt: new Date().toISOString(),
          },
        });
      } catch (error) {
        console.error(
          `❌ Failed to persist sent Press Release campaign state for ${docKey}:`,
          error
        );
      }
    };

    const fetchCompletePressRelease = async (entry: any) => {
      if (typeof strapi.documents === 'function' && entry?.documentId) {
        const publishedDoc = await strapi
          .documents('api::press-release.press-release')
          .findOne({
            documentId: entry.documentId,
            status: 'published',
            populate: ['pdf_file'],
          });
        if (publishedDoc) {
          return publishedDoc;
        }
      }

      if (typeof strapi.entityService?.findOne === 'function' && entry?.id != null) {
        const entity = await strapi.entityService.findOne(
          'api::press-release.press-release',
          entry.id,
          { populate: ['pdf_file'] }
        );
        if (entity) {
          return entity;
        }
      }

      return entry;
    };

    const dispatchPressReleaseCampaign = async (
      result: any,
      source: 'afterCreate' | 'afterUpdate'
    ) => {
      if (!PRESS_RELEASE_EMAIL_ENABLED) {
        const isUpdatePublish =
          source === 'afterUpdate' ||
          (Boolean(result.firstPublishedAt) &&
            Math.abs(
              new Date(result.publishedAt).getTime() -
                new Date(result.firstPublishedAt).getTime()
            ) > 2000);
        logPressReleaseEmailDisabled(
          result.title,
          isUpdatePublish ? 'Updated' : 'Published'
        );
        return;
      }

      const docKey = getPressReleaseDocKey(result);
      const publishContext = pressReleasePublishContext.getStore();

      if (
        publishContext?.isRepublish &&
        (!publishContext.documentId || publishContext.documentId === result.documentId)
      ) {
        console.info(
          `🛡️ Duplicate Press Release campaign prevented (republish of already-published document): ${docKey || result.title || 'unknown'}. Campaign NOT sent.`
        );
        return;
      }

      if (docKey) {
        if (
          knownPublishedPressReleaseDocumentIds.has(docKey) ||
          sentPressReleaseDocumentIds.has(docKey)
        ) {
          console.info(
            `🛡️ Duplicate Press Release campaign prevented (already published/sent): ${docKey}. Campaign NOT sent.`
          );
          return;
        }

        if (inFlightPressReleaseDocumentIds.has(docKey)) {
          console.info(
            `🛡️ Duplicate Press Release campaign prevented (send already in flight): ${docKey}. Campaign NOT sent.`
          );
          return;
        }

        inFlightPressReleaseDocumentIds.add(docKey);
      }

      try {
        if (docKey) {
          const persistedRecord: any = await getPersistedCampaignRecord(docKey);
          if (persistedRecord) {
            sentPressReleaseDocumentIds.add(docKey);
            knownPublishedPressReleaseDocumentIds.add(docKey);
            console.info(
              `🛡️ Duplicate Press Release campaign prevented (persisted send record exists: campaignId=${persistedRecord.campaignId || 'unknown'}, sentAt=${persistedRecord.sentAt || 'unknown'}) for ${docKey}. Campaign NOT sent.`
            );
            return;
          }
        }

        const completeEntry: any = await fetchCompletePressRelease(result);
        console.log(
          `📧 Press Release Mailchimp workflow triggered (${source}):`,
          docKey || result.id
        );
        const sendResult = await mailchimpService.sendCampaign('press-release', completeEntry);

        if (sendResult?.sent) {
          if (docKey) {
            sentPressReleaseDocumentIds.add(docKey);
            knownPublishedPressReleaseDocumentIds.add(docKey);
            await persistCampaignSentRecord(docKey, sendResult.campaignId);
          }
          console.log(
            `✅ Press Release Mailchimp campaign ACTUALLY SENT (campaignId: ${sendResult.campaignId || 'unknown'}) for:`,
            docKey || result.id
          );
        } else if (
          sendResult?.reason === 'non_production' ||
          sendResult?.reason === 'disabled'
        ) {
          console.info(
            `ℹ️ Press Release ${docKey || result.id} evaluated only — Mailchimp campaign NOT SENT (reason: ${sendResult.reason}).`
          );
        } else {
          console.error(
            `❌ Press Release Mailchimp campaign failed / NOT SENT for ${docKey || result.id} (reason: ${sendResult?.reason || 'unknown'}).`
          );
        }
      } catch (error: any) {
        console.error(
          `❌ Press Release Mailchimp campaign failed for ${docKey || result.id} (reason: ${error?.message || 'unexpected_error'}).`
        );
      } finally {
        if (docKey) {
          inFlightPressReleaseDocumentIds.delete(docKey);
        }
      }
    };

    if (typeof strapi.documents?.use === 'function') {
      strapi.documents.use(async (context, next) => {
        if (context.uid !== 'api::press-release.press-release') {
          return next();
        }

        const params = context.params as Record<string, any> | undefined;
        const documentId = params?.documentId as string | undefined;

        if (context.action === 'unpublish') {
          if (documentId) {
            knownPublishedPressReleaseDocumentIds.add(documentId);
          }
          return next();
        }

        const isPublishAction =
          context.action === 'publish' ||
          (context.action === 'update' && params?.status === 'published');

        if (!isPublishAction || !documentId) {
          return next();
        }

        let isRepublish = knownPublishedPressReleaseDocumentIds.has(documentId);
        if (!isRepublish && typeof strapi.db?.query === 'function') {
          // Check before Strapi deletes the old published version inside publish()
          const existingPublished = await strapi.db
            .query('api::press-release.press-release')
            .findOne({
              select: ['id'],
              where: {
                documentId,
                publishedAt: { $ne: null },
              },
            });
          if (existingPublished) {
            isRepublish = true;
            knownPublishedPressReleaseDocumentIds.add(documentId);
          }
        }

        return pressReleasePublishContext.run({ documentId, isRepublish }, () => next());
      });
    }

    // Register lifecycle hooks for press-release
    strapi.db.lifecycles.subscribe({
      models: ['api::press-release.press-release'],
      async afterCreate(event) {
        const { result } = event;

        // Strapi v5 draftAndPublish creates a draft row first (publishedAt: null)
        // and creates the published row (publishedAt: Date) on publish.
        if (!result?.publishedAt) {
          console.info(
            '📝 Press Release draft created (skipping Mailchimp campaign):',
            result?.documentId || result?.id
          );
          return;
        }

        console.log(
          '📢 Press Release publication event detected (afterCreate):',
          result.documentId || result.id
        );
        await dispatchPressReleaseCampaign(result, 'afterCreate');
      },
      async beforeUpdate(event) {
        const where = event.params?.where;
        if (!where || typeof strapi.db?.query !== 'function') {
          return;
        }

        try {
          const existing = await strapi.db
            .query('api::press-release.press-release')
            .findOne({
              select: ['id', 'documentId', 'publishedAt'],
              where,
            });
          event.state = {
            ...event.state,
            wasPublished: Boolean(existing?.publishedAt),
          };
        } catch (error) {
          console.warn('⚠️ Could not inspect prior Press Release state in beforeUpdate:', error);
        }
      },
      async afterUpdate(event) {
        const { result } = event;

        // Only handle email distribution when transitioning a draft to published
        if (!result?.publishedAt) {
          console.info(
            '📝 Press Release draft updated (skipping Mailchimp campaign):',
            result?.documentId || result?.id
          );
          return;
        }

        console.log(
          '📢 Press Release published entry update event detected (afterUpdate):',
          result.documentId || result.id
        );

        if (!PRESS_RELEASE_EMAIL_ENABLED) {
          logPressReleaseEmailDisabled(result.title, 'Updated');
          return;
        }

        if (event.state?.wasPublished) {
          console.info(
            `🛡️ Duplicate Press Release campaign prevented (update to already-published entry): ${result.documentId || result.id}. Campaign NOT sent.`
          );
          return;
        }

        if (event.params?.data?.publishedAt) {
          await dispatchPressReleaseCampaign(result, 'afterUpdate');
        }
      },
      async afterDelete(event) {
        const { result } = event;
        if (result?.publishedAt && result?.documentId) {
          knownPublishedPressReleaseDocumentIds.add(result.documentId);
        }
      },
    });

    // Register lifecycle hooks for stock-price
    strapi.db.lifecycles.subscribe({
      models: ['api::stock-price.stock-price'],
      async afterCreate(event) {
        const { result } = event;
        console.log('📈 Lifecycle afterCreate triggered for stock-price:', result.documentId || result.id);

        // Only send email if the document is published
        if (result.publishedAt) {
          try {
            console.log('📧 Stock-price Mailchimp workflow triggered (published)');
            console.log(`📧 Passing stock entry ID ${result.id} with date ${result.date} to Mailchimp`);
            await mailchimpService.sendCampaign('stock-price', result);
          } catch (error: any) {
            console.error('❌ Failed to send Mailchimp campaign for stock price:', error?.message || error);
          }
        } else {
          console.log('ℹ️ Stock-price entry is not published, skipping Mailchimp campaign');
        }
      },
      async afterUpdate(event) {
        const { result } = event;
        console.log('📈 Lifecycle afterUpdate triggered for stock-price:', result.documentId || result.id);

        // Send email when document is published (transitioned from draft to published)
        if (result.publishedAt && event.params?.data?.publishedAt) {
          try {
            console.log('📧 Stock-price Mailchimp workflow triggered (transitioned to published)');
            console.log(`📧 Passing stock entry ID ${result.id} with date ${result.date} to Mailchimp`);
            await mailchimpService.sendCampaign('stock-price', result);
          } catch (error: any) {
            console.error('❌ Failed to send Mailchimp campaign for stock price:', error?.message || error);
          }
        }
      },
    });

    // Register lifecycle hooks for career applications
    strapi.db.lifecycles.subscribe({
      models: ['api::career.career'],
      async afterCreate(event) {
        const { result } = event;
        console.log('💼 New career application received:', result.fullName);

        try {
          // Fetch the complete entry with populated media fields
          const completeEntry: any = await strapi.entityService.findOne(
            'api::career.career',
            result.id,
            {
              populate: ['resume', 'problemSolutionAttachment'],
            }
          );

          await careerNotificationService.sendApplicationNotification({
            fullName: completeEntry.fullName,
            email: completeEntry.email,
            phone: completeEntry.phone,
            interstedRole: completeEntry.interstedRole,
            portfolio_Link: completeEntry.portfolio_Link,
            resume: completeEntry.resume,
            problemSolutionAttachment: completeEntry.problemSolutionAttachment,
          });
        } catch (error) {
          console.error('Failed to send career notification:', error);
        }
      },
    });

    // Register lifecycle hooks for email-alert (optional: sync with Mailchimp)
    strapi.db.lifecycles.subscribe({
      models: ['api::email-alert.email-alert'],
      async afterCreate(event) {
        const { result } = event;
        console.log('📧 New email alert subscriber:', result.email);

        try {
          await mailchimpService.syncSubscriber({
            email: result.email,
            firstName: result.firstName,
            lastName: result.lastName,
            pressReleases: result.pressReleases,
            secFilings: result.secFilings,
            stockPrices: result.stockDetailEndOfDay,
          });
        } catch (error) {
          console.error('Failed to sync subscriber to Mailchimp:', error);
        }

        // ONE consolidated confirmation email covering the complete current
        // preference set. Preference sync above may touch several Mailchimp
        // tags, but confirmation dispatch is this single central operation.
        // Duplicate protection lives in the service and is store-backed.
        try {
          await emailAlertConfirmationService.sendConfirmation({
            strapi,
            email: result.email,
            selected: selectedCategoriesFromRecord(result),
          });
        } catch (error) {
          console.error('Failed to send email alert confirmation:', error);
        }
      },
      async afterUpdate(event) {
        const { result } = event;
        console.log('📧 Email alert subscriber updated:', result.email);

        try {
          await mailchimpService.syncSubscriber({
            email: result.email,
            firstName: result.firstName,
            lastName: result.lastName,
            pressReleases: result.pressReleases,
            secFilings: result.secFilings,
            stockPrices: result.stockDetailEndOfDay,
          });
        } catch (error) {
          console.error('Failed to sync subscriber to Mailchimp:', error);
        }

        // ONE consolidated confirmation email covering the complete current
        // preference set. Preference sync above may touch several Mailchimp
        // tags, but confirmation dispatch is this single central operation.
        // Duplicate protection lives in the service and is store-backed.
        try {
          await emailAlertConfirmationService.sendConfirmation({
            strapi,
            email: result.email,
            selected: selectedCategoriesFromRecord(result),
          });
        } catch (error) {
          console.error('Failed to send email alert confirmation:', error);
        }
      },
    });
  },

  /**
   * An asynchronous bootstrap function that runs before
   * your application gets started.
   *
   * This gives you an opportunity to set up your data model,
   * run jobs, or perform some special logic.
   */
  bootstrap({ strapi }: { strapi: Core.Strapi }) {
    // Log API keys configuration on startup safely
    console.log('🚀 Server starting...');
    console.log('📋 MASSIVE_API_KEY:', process.env.MASSIVE_API_KEY ? 'PRESENT' : 'MISSING');
    console.log('📋 MAILCHIMP_API_KEY:', process.env.MAILCHIMP_API_KEY ? 'PRESENT' : 'MISSING');

    // Initialize Mailchimp service
    mailchimpService.configure({
      apiKey: process.env.MAILCHIMP_API_KEY || '',
      serverPrefix: process.env.MAILCHIMP_SERVER_PREFIX || '',
      listId: process.env.MAILCHIMP_LIST_ID || '',
    });

    // Initialize career notification service
    careerNotificationService.configure();
  },
};
