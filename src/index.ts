import type { Core } from '@strapi/strapi';
import { mailchimpService, PRESS_RELEASE_EMAIL_ENABLED } from './services/mailchimp';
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

    // Register lifecycle hooks for press-release
    strapi.db.lifecycles.subscribe({
      models: ['api::press-release.press-release'],
      async afterCreate(event) {
        const { result } = event;
        console.log('📰 New Press Release created:', result.documentId);

        // Only handle email distribution if the document is published
        if (result.publishedAt) {
          if (!PRESS_RELEASE_EMAIL_ENABLED) {
            const isUpdatePublish =
              Boolean(result.firstPublishedAt) &&
              Math.abs(
                new Date(result.publishedAt).getTime() -
                  new Date(result.firstPublishedAt).getTime()
              ) > 2000;
            logPressReleaseEmailDisabled(
              result.title,
              isUpdatePublish ? 'Updated' : 'Published'
            );
            return;
          }

          try {
            const completeEntry: any = await strapi.entityService.findOne(
              'api::press-release.press-release',
              result.id,
              { populate: ['pdf_file'] }
            );
            await mailchimpService.sendCampaign('press-release', completeEntry);
          } catch (error) {
            console.error('Failed to send Mailchimp campaign for press release:', error);
          }
        }
      },
      async afterUpdate(event) {
        const { result } = event;
        console.log('📰 Press Release updated:', result.documentId);

        // Only handle email distribution when a published press release is updated or published
        if (result.publishedAt) {
          if (!PRESS_RELEASE_EMAIL_ENABLED) {
            logPressReleaseEmailDisabled(result.title, 'Updated');
            return;
          }

          if (event.params?.data?.publishedAt) {
            try {
              const completeEntry: any = await strapi.entityService.findOne(
                'api::press-release.press-release',
                result.id,
                { populate: ['pdf_file'] }
              );
              await mailchimpService.sendCampaign('press-release', completeEntry);
            } catch (error) {
              console.error('Failed to send Mailchimp campaign for press release:', error);
            }
          }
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
