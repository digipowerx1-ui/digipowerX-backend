/**
 * early-access controller
 */

import { factories } from '@strapi/strapi';
import { mailchimpService } from '../../../services/mailchimp';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default factories.createCoreController(
  'api::early-access.early-access',
  ({ strapi }) => ({
    async subscribe(ctx) {
      const { email } = (ctx.request.body?.data || ctx.request.body || {}) as {
        email?: string;
      };

      if (!email || !EMAIL_REGEX.test(email)) {
        return ctx.badRequest('A valid email is required');
      }

      const normalizedEmail = email.trim().toLowerCase();

      try {
        // Upsert into Strapi (don't fail if email already exists). The `email`
        // attribute is unique, so an existing row is a durable, restart-safe
        // record that this address has already been welcomed.
        const existing = await strapi.db
          .query('api::early-access.early-access')
          .findOne({ where: { email: normalizedEmail } });

        let entry = existing;
        const isNewSignup = !existing;

        if (isNewSignup) {
          entry = await strapi.entityService.create(
            'api::early-access.early-access',
            { data: { email: normalizedEmail } }
          );
        }

        // Only a first-time signup triggers the welcome email. Re-submitting an
        // address that is already on the list must not send a second copy.
        let emailSent = false;
        if (isNewSignup) {
          try {
            emailSent = await mailchimpService.sendEarlyAccessEmail(
              normalizedEmail
            );
          } catch (mailErr) {
            console.error('❌ Failed to send early access email:', mailErr);
            // Don't fail the request if email delivery fails; record is saved
          }
        } else {
          console.info(
            'ℹ️  Early access address already on the list; welcome email not resent.'
          );
        }

        ctx.send({
          data: {
            email: normalizedEmail,
            id: entry?.id,
            alreadySubscribed: !isNewSignup,
            emailSent,
          },
          message: !isNewSignup
            ? 'This email is already on the early access list'
            : emailSent
              ? 'Early access email sent'
              : 'Signed up for early access; the welcome email could not be sent',
        });
      } catch (err: any) {
        console.error('❌ Early access subscribe error:', err);
        return ctx.internalServerError(
          err?.message || 'Failed to process early access request'
        );
      }
    },
  })
);
