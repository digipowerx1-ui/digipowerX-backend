/**
 * contact-form controller
 *
 * Intentionally the stock core controller. Notifications are dispatched from the
 * content-type lifecycle (`content-types/contact-form/lifecycles.ts`) so that
 * every write path — public API, admin Content Manager and programmatic creates
 * — triggers exactly one admin notification and one customer confirmation.
 * Adding a dispatch here as well would double-send for public API submissions.
 */

import { factories } from '@strapi/strapi';

export default factories.createCoreController('api::contact-form.contact-form');
