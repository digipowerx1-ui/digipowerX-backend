# DigiPowerX — Early Access Email Trigger & Template Source Audit

**Repository:** `C:\Users\pc\Desktop\dgxx-backend\digipowerX-backend`
**Audit date:** 2026-12-31
**Task type:** Read-only codebase investigation (no code, data, `.env`, Mailchimp audience or campaign was modified; no email was sent)
**Strapi version:** 5.29.0 · **Mailchimp client:** `@mailchimp/mailchimp_marketing` 3.0.80

---

## A. Executive summary

**The Early Access welcome email is sent by application code, not by a Mailchimp automation, customer journey, or stored Mailchimp template.**

For every accepted `POST /api/early-access` request the backend:

1. Upserts the address into the Mailchimp audience with the tag `EARLY_ACCESS`.
2. Waits 3 seconds.
3. **Creates a brand-new one-off Mailchimp "regular" campaign**, segmented down to that single email address.
4. Uploads HTML that is generated inline in TypeScript (`campaigns.setContent`).
5. Calls `campaigns.send` on that campaign immediately.

Mailchimp is therefore only the *delivery* mechanism. Nothing in the repository references a Mailchimp template ID, automation, or customer journey — `grep -rni "templateId|template_id|automation|journey"` over `src/` and `config/` returns **zero matches**.

The campaign in the supplied screenshot is a direct match for this code path. The screenshot's campaign name
`Early Access - Mike.Clark1092@Gmail.Com - 2026-12-31T01:41:35.597Z`
is exactly the format built at [`src/services/mailchimp.ts:940`](../../src/services/mailchimp.ts#L940):

```ts
title: `Early Access - ${normalizedEmail} - ${new Date().toISOString()}`,
```

(The code normalizes the address to lower case at line 893; the title-cased rendering in the screenshot is Mailchimp's own UI display convention for campaign names, not a difference in the data sent.)

The screenshot's sender name `DigiPowerX` and sender address `ir@digipowerx.com` are the hard-coded fallbacks at lines 938–939.

---

## B. Exact execution flow

Only components verified in this repository are shown. The frontend step could not be verified (see section F of the limitations and the matrix) and is marked accordingly.

```
[Frontend form — NOT VERIFIED, repo not present in workspace]
        │  POST { email } or { data: { email } }
        ▼
POST /api/early-access
  src/api/early-access/routes/early-access.ts:7-16
  custom route object (NOT createCoreRouter) · auth: false · no policies · no middlewares
        │
        ▼
Controller action  early-access.subscribe
  src/api/early-access/controllers/early-access.ts:13-56
        │
        ├─ 14-16  read email from ctx.request.body.data ?? ctx.request.body
        ├─ 18-20  EMAIL_REGEX validation → ctx.badRequest('A valid email is required')
        ├─ 22     normalizedEmail = email.trim().toLowerCase()
        │
        ├─ 26-28  strapi.db.query('api::early-access.early-access').findOne({ where: { email } })
        ├─ 31-36  if NOT found → strapi.entityService.create(...)      ← Strapi row written here
        │
        ├─ 39-44  try { await mailchimpService.sendEarlyAccessEmail(normalizedEmail) }
        │         catch → console.error, request is NOT failed
        │                       │
        │                       ▼
        │         src/services/mailchimp.ts:881-956  sendEarlyAccessEmail()
        │           ├─ 882-885  if (!isConfigured) → warn + return (no email, no throw)
        │           ├─ 887-891  if (!MAILCHIMP_LIST_ID) → error log + return
        │           ├─ 897-905  mailchimp.lists.setListMember(listId, md5(email), {
        │           │              email_address, status_if_new: 'subscribed',
        │           │              tags: ['EARLY_ACCESS'] })          ← audience upsert
        │           ├─ 915      await sleep(3000)   // let Mailchimp index the member
        │           ├─ 918      html = this.generateEarlyAccessEmailContent(normalizedEmail)
        │           ├─ 920-942  mailchimp.campaigns.create({ type:'regular',
        │           │              recipients.segment_opts → condition EmailAddress merge0 is <email>,
        │           │              settings: { subject_line, from_name, reply_to, title } })
        │           ├─ 948      mailchimp.campaigns.setContent(campaign.id, { html })
        │           └─ 949      mailchimp.campaigns.send(campaign.id)   ← the email is sent HERE
        │
        └─ 46-49  ctx.send({ data: { email, id }, message: 'Early access email sent' })
                  (sent unconditionally, even when the Mailchimp step threw)
        ▼
Mailchimp delivers the one-off campaign → recipient inbox
```

### Which of the enumerated mechanisms apply (spec §3)

| # | Mechanism | Applies? | Evidence |
|---|---|---|---|
| 1 | Only saves a record in Strapi | No | controller:40 always calls the mail service |
| 2 | Adds the email to a Mailchimp audience | **Yes** | mailchimp.ts:897-905 `lists.setListMember` |
| 3 | Triggers an *automated* Mailchimp welcome email | **No** | no automation/journey/template reference anywhere in `src/` or `config/` |
| 4 | Creates and sends an individual campaign through code | **Yes** | mailchimp.ts:920-949 `campaigns.create` → `setContent` → `send` |
| 5 | Sends directly through another provider | No | `config/plugins.ts` is `export default () => ({})` — no Strapi email provider; `sendEarlyAccessEmail` has exactly one caller (controller:40) and no Resend/SMTP path exists for Early Access |
| 6 | Triggers an external webhook or automation | No | no webhook handlers, no cron config (`config/` has no `cron-tasks.ts`), `config/middlewares.ts` is the stock Strapi list |
| 7 | More than one of these | **Yes — 2 + 4** | audience upsert *and* a code-created campaign, in that order, in one function |

**Trigger location: the controller.** Not a lifecycle, not a Document Service middleware, not a Mailchimp automation.

Verified absences:
- `find src -name "lifecycles.ts"` returns only `src/api/contact-form/content-types/contact-form/lifecycles.ts` — **there is no Early Access lifecycle hook**.
- `src/index.ts` subscribes DB lifecycles for `sec-filing`, `press-release`, `stock-price`, `career` and `email-alert` only — Early Access is absent.
- The single `strapi.documents.use(...)` middleware (`src/index.ts:266`) returns `next()` immediately unless `context.uid === 'api::press-release.press-release'` (line 267-269), so it never touches Early Access.

**Consequence:** because the trigger lives in the content-API controller, an Early Access entry created through the **admin Content Manager** (which posts to `/content-manager/collection-types/...` and goes straight to the Document Service) **sends no email at all**. Only `POST /api/early-access` sends.

**Route-name correction:** the task assumed `POST /api/early-accesses`. That endpoint **does not exist**. `src/api/early-access/routes/early-access.ts` exports a plain route array rather than `factories.createCoreRouter(...)`, so the default pluralized CRUD router is never registered. The one and only Early Access endpoint is **`POST /api/early-access`** (singular), and `auth: false` makes it fully public — it bypasses the users-permissions role/permission system entirely.

---

## C. Email template source

**The template is in this repository, generated programmatically. It is not managed inside Mailchimp.**

| Property | Value | Location |
|---|---|---|
| Source | Private method `generateEarlyAccessEmailContent(email: string): string` returning a TypeScript template literal | `src/services/mailchimp.ts:958-1047` |
| Standalone HTML file | **None.** No `.html` file for Early Access exists (contrast: Contact Form uses `email-templates/contact-form/*.html`) | — |
| Mailchimp template ID | **None referenced** | — |
| Subject line | `"You're on the DigiPowerX Early Access list"` | `mailchimp.ts:917` |
| Sender name | `process.env.MAILCHIMP_FROM_NAME \|\| 'DigiPowerX'` | `mailchimp.ts:938` |
| Sender / reply-to address | `process.env.MAILCHIMP_REPLY_TO \|\| 'ir@digipowerx.com'` | `mailchimp.ts:939` |
| Campaign title (internal) | `` `Early Access - ${normalizedEmail} - ${new Date().toISOString()}` `` | `mailchimp.ts:940` |
| HTML delivery to Mailchimp | `mailchimp.campaigns.setContent(campaign.id, { html })` | `mailchimp.ts:948` |

### Screenshot strings matched to source lines

| Screenshot element | Source | Line |
|---|---|---|
| `🚀 You're In!` | `<h1 …>&#128640; You're In!</h1>` | `mailchimp.ts:975` |
| `Welcome to DigiPowerX Early Access` (subtitle) | `<p …>Welcome to DigiPowerX Early Access</p>` | `mailchimp.ts:976` |
| `<title>` | `Welcome to DigiPowerX Early Access` | `mailchimp.ts:966` |
| Body — "Thanks for signing up … added `<email>`" | `Thanks for signing up for early access to <strong>DigiPowerX</strong>! We've added <strong>${email}</strong> …` | `mailchimp.ts:983-985` |
| CTA `Visit DigiPowerX →` | `<a href="${baseUrl}" …>Visit DigiPowerX &rarr;</a>` | `mailchimp.ts:993` |
| Sender `DigiPowerX` | `from_name` fallback | `mailchimp.ts:938` |
| Sender `ir@digipowerx.com` | `reply_to` fallback | `mailchimp.ts:939` |
| Campaign name format | `title` | `mailchimp.ts:940` |

### Dynamic variables and mappings

| Variable | Source | Rendered at | Notes |
|---|---|---|---|
| `${email}` | `normalizedEmail` — the submitted address, trimmed + lower-cased (controller:22) | `mailchimp.ts:984` | Interpolated server-side, **not** a Mailchimp merge tag |
| `${baseUrl}` | `process.env.FRONTEND_URL \|\| 'https://digipowerx.com'` | `mailchimp.ts:959`, used at 993 (CTA) and 1006 (footer link) | CTA destination |
| `*\|UNSUB\|*` | Mailchimp merge tag, resolved by Mailchimp at send time | `mailchimp.ts:1007` | The only Mailchimp-side dynamic token in the template |

No `*|FNAME|*`, `*|EMAIL|*` or other audience merge fields are used — personalization is done in Node before the HTML is uploaded.

Static assets: the five social icons in the footer (`mailchimp.ts:1013-1033`) are absolute Cloudinary PNG URLs under `res.cloudinary.com/dntahkr0a/image/upload/v1798698550-551/social-*`. There are no relative asset paths and no `{{asset_base_url}}` placeholder in this template.

Styling is fully inline, table-based, 600 px fixed width, with a `linear-gradient` header (`mailchimp.ts:974`) — note that CSS gradients are unsupported in Outlook desktop and will fall back to no background there; this is an observation, not a defect in scope for this audit.

---

## D. Relevant source files

| File | Lines | What it establishes |
|---|---|---|
| `src/api/early-access/content-types/early-access/schema.json` | whole file | Collection `early_accesses`, `draftAndPublish: false`, single attribute `email` (`type: email`, `required: true`, **`unique: true`**) |
| `src/api/early-access/routes/early-access.ts` | 5-17 | The only route: `POST /early-access` → `early-access.subscribe`, `auth: false`, no policies/middlewares. No core router ⇒ no `/api/early-accesses` CRUD |
| `src/api/early-access/controllers/early-access.ts` | 13-56 | The whole trigger. 18-20 validation · 22 normalization · 26-36 Strapi dedupe + create · **40 the email call** · 41-44 swallow-and-log · 46-49 optimistic success response · 50-55 outer catch → 500 |
| `src/api/early-access/services/early-access.ts` | whole file | Plain `factories.createCoreService('api::early-access.early-access')` — **contains no email logic** |
| `src/services/mailchimp.ts` | 29-45 | `MailchimpService.configure()` — the only place `mailchimp.setConfig({ apiKey, server })` is called; sets `isConfigured` |
| `src/services/mailchimp.ts` | 872-875 | `getSubscriberHash` — MD5 of the lower-cased email, Mailchimp's subscriber hash |
| `src/services/mailchimp.ts` | **881-956** | `sendEarlyAccessEmail` — audience upsert, 3 s wait, campaign create/setContent/send, error handling |
| `src/services/mailchimp.ts` | **958-1047** | `generateEarlyAccessEmailContent` — the actual HTML template |
| `src/services/mailchimp.ts` | 1051 | `export const mailchimpService = new MailchimpService()` — module-level singleton |
| `src/index.ts` | 518-522 | `bootstrap()` calls `mailchimpService.configure({ apiKey, serverPrefix, listId })` once at startup |
| `src/index.ts` | 266-269 | The only Document Service middleware; hard-scoped to `api::press-release.press-release` |
| `config/plugins.ts` | whole file | `export default () => ({})` — **no Strapi email provider configured**, confirming no second sending path |
| `config/middlewares.ts` | whole file | Stock Strapi middleware list only — no custom notification middleware |
| `tests/contact-form-notification.test.ts` | 1051-1073 | Existing test calls `generateEarlyAccessEmailContent('early@example.com')` and asserts on the returned HTML under the name `mailchimp-early-access` — independent confirmation that the HTML originates in code |

Callers of the send function (exhaustive, `grep -rn "sendEarlyAccessEmail" src/ tests/`):

```
src/api/early-access/controllers/early-access.ts:40   ← the one production caller
src/services/mailchimp.ts:881                         ← the definition
tests/contact-form-notification.test.ts:1003          ← a typeof assertion only
```

**There is exactly one production code path that can send this email.**

---

## E. Environment variables

Names only — no values were read, printed or logged during this audit.

| Variable | Read at | Purpose | Fallback in code |
|---|---|---|---|
| `MAILCHIMP_API_KEY` | `src/index.ts:519` | Mailchimp client auth | `''` → `configure()` marks the service unconfigured |
| `MAILCHIMP_SERVER_PREFIX` | `src/index.ts:520` | Mailchimp data-center prefix | `''` → same as above |
| `MAILCHIMP_LIST_ID` | `src/index.ts:521`, `src/services/mailchimp.ts:887` | Target audience for both the upsert and the campaign | none — missing value aborts the send (lines 888-891) |
| `MAILCHIMP_FROM_NAME` | `src/services/mailchimp.ts:938` | Campaign sender name | `'DigiPowerX'` |
| `MAILCHIMP_REPLY_TO` | `src/services/mailchimp.ts:939` | Campaign reply-to / sender address | `'ir@digipowerx.com'` |
| `FRONTEND_URL` | `src/services/mailchimp.ts:959` | CTA and footer link target | `'https://digipowerx.com'` |

`src/index.ts:515` logs only `'PRESENT'` / `'MISSING'` for `MAILCHIMP_API_KEY`, never the value — that is correct handling and should be preserved.

---

## F. Failure handling

All failure modes trace through `sendEarlyAccessEmail` (mailchimp.ts:881-956) into the controller's inner `try/catch` (controller:39-44).

| Failure | Code behaviour | Request outcome | Strapi row | Email |
|---|---|---|---|---|
| Service unconfigured (missing API key or server prefix) | `console.warn` + **silent `return`** — does not throw | **200 OK**, `message: 'Early access email sent'` | Saved | **Not sent** |
| `MAILCHIMP_LIST_ID` absent | `console.error('❌ MAILCHIMP_LIST_ID not configured')` + `return` (887-891) | **200 OK**, same message | Saved | **Not sent** |
| `lists.setListMember` rejects (auth, rate limit, network, invalid address) | `console.error(error?.response?.body \|\| error)` then **`throw`** (907-910) | Caught at controller:41-44 → `console.error` → **200 OK**, same message | Saved | Not sent |
| `campaigns.create` / `setContent` / `send` rejects | `console.error` then **`throw`** (952-955) | Same as above → **200 OK** | Saved | Not sent, **but the contact is already subscribed and tagged `EARLY_ACCESS`** |
| `campaigns.create` returns no `id` | `throw new Error('Failed to create early access campaign')` (944-946) | Same as above | Saved | Not sent |
| Strapi `entityService.create` rejects (e.g. unique-constraint race) | Outer catch (50-55) → `ctx.internalServerError` | Not saved | **Not attempted** — the create precedes the email call |

Verified characteristics:

- **The Strapi entry is always saved when the email fails.** The row is written at controller:31-36, before the email is attempted, and the inner catch at 41-44 explicitly comments *"Don't fail the request if email delivery fails; record is saved."*
- **There is no retry mechanism** of any kind — no backoff, no queue, no dead-letter, no scheduled re-send. One attempt per request.
- **Error logging is `console.error` only.** It does not use `strapi.log`, so these lines are outside Strapi's structured logger and carry no request correlation. There is no persisted failure record, so a failed signup is invisible once the process log rotates.
- **The success response is unconditional and therefore misleading.** `ctx.send({ … message: 'Early access email sent' })` at controller:46-49 is reached on every non-throwing path, including every failure row in the table above. A caller — including the frontend — cannot distinguish "sent" from "silently not sent".
- **Partial-state risk:** the audience upsert (897-905) and the campaign send (920-949) are not atomic and are separated by a 3-second sleep. If the campaign stage fails, the address remains permanently subscribed with the `EARLY_ACCESS` tag but never receives a welcome email, and nothing in the system records that gap.
- **The 3-second `setTimeout` (915)** is a fixed, unverified wait for Mailchimp to index the new member into the segment. It is neither a guarantee nor a retry: if indexing is slower, `campaigns.send` can succeed against a segment that matches zero recipients, producing a *sent* campaign with no delivery — and the code would log success.

---

## G. Duplicate handling

### What is protected

| Layer | Protection | Evidence |
|---|---|---|
| Strapi row | `email` is `unique: true` in the schema, plus an explicit pre-check | `schema.json` attributes; `controller.ts:26-28` `findOne({ where: { email } })`, create only `if (!existing)` (31-36) |
| Mailchimp contact | `lists.setListMember` is an idempotent PUT-style upsert keyed on the MD5 subscriber hash, with `status_if_new: 'subscribed'` so an existing subscriber's status is never overwritten | `mailchimp.ts:897-905`, hash at 872-875 |
| Tagging | Re-applying `EARLY_ACCESS` to an already-tagged member is a no-op | `mailchimp.ts:903` |

### The gap — duplicate emails are **not** prevented

`sendEarlyAccessEmail` is called at `controller.ts:40`, which sits **outside** the `if (!existing)` block that guards the Strapi create (lines 31-36). The dedupe check therefore protects the database row and nothing else.

```ts
let entry = existing;
if (!existing) {                       // ← dedupe guards ONLY the row
  entry = await strapi.entityService.create(...);
}

try {
  await mailchimpService.sendEarlyAccessEmail(normalizedEmail);   // ← runs EVERY time
}
```

**Answer to spec question 9: yes, the same user can receive duplicate welcome emails.** Submitting an address that is already in the table skips the Strapi create, then still creates and sends a *new* one-off campaign. Ten submissions of the same address produce one database row, one audience contact — and ten sent campaigns, ten inbox copies.

There is no persisted "already notified" marker for Early Access. This is a notable contrast with the Contact Form flow in this same repository, whose lifecycle writes a record into the Strapi core store (`contact-form-notifications` / `notified_<documentId>`) *before* dispatch to achieve at-most-once delivery across process restarts and concurrent events. Early Access has no equivalent.

### Concurrency

Two simultaneous requests for a brand-new address can both pass the `findOne` at 26-28 and both reach `entityService.create`. The unique constraint rejects the second, which falls to the **outer** catch (50-55) and returns `500` — and because the create precedes the email call, that second request never reaches line 40. Concurrency on a *new* address therefore yields a 500 rather than a duplicate email. Concurrency on an *existing* address yields duplicate emails, as above.

### Content Manager writes

Entries created by an admin in the Content Manager never run `subscribe`, so they produce a row with no audience upsert and no email. The database and the Mailchimp audience can drift apart with no reconciliation.

---

## H. Verification matrix

| Check | Result |
|---|---|
| Early Access API identified | **PASS** — `POST /api/early-access` (singular; `/api/early-accesses` does not exist), `routes/early-access.ts:7-16` |
| Controller and service traced | **PASS** — `controllers/early-access.ts:13-56`; `services/early-access.ts` is a bare core service with no email logic |
| Email trigger identified | **PASS** — `controllers/early-access.ts:40`, in the controller; no lifecycle, middleware or automation involved |
| Mailchimp integration traced | **PASS** — `services/mailchimp.ts:881-956`; `lists.setListMember` → `campaigns.create` → `campaigns.setContent` → `campaigns.send` |
| Actual template source identified | **PASS (in repository)** — `services/mailchimp.ts:958-1047`, generated programmatically; **not** an external Mailchimp template |
| Sender configuration identified | **PASS** — `from_name` 938, `reply_to` 939, `subject_line` 917 |
| Audience/list configuration identified | **PASS** — `MAILCHIMP_LIST_ID` at `mailchimp.ts:887`, used for both the upsert and `recipients.list_id`, narrowed by `segment_opts` (922-935) |
| Frontend flow verified | **NOT AVAILABLE** — no frontend repository in the workspace |
| Failure handling understood | **PASS** — see section F; every failure returns HTTP 200 with `'Early access email sent'` |
| Duplicate handling understood | **PASS** — row and contact deduped; **email send is not deduped** (section G) |

---

## I. Final conclusion

**Where does this email template come from?**

From the backend source code — `src/services/mailchimp.ts`, lines 958-1047, the private method `generateEarlyAccessEmailContent(email)`. It is a TypeScript template literal that builds the complete HTML document inline, with the recipient's address interpolated server-side at line 984 and the CTA/footer URL taken from `FRONTEND_URL` at line 959. Every visual element in the screenshot — the `🚀 You're In!` heading (975), the `Welcome to DigiPowerX Early Access` subtitle (976), the body copy (983-989), the `Visit DigiPowerX →` button (993), the Cloudinary social icons (1013-1033) — is literal text in that method. There is no HTML file for this email anywhere in the repository, and no Mailchimp-managed template, automation, or customer journey is referenced in the codebase at all.

**What exactly causes it to be sent when a new Early Access entry is created?**

A single line of application code: `await mailchimpService.sendEarlyAccessEmail(normalizedEmail)` at `src/api/early-access/controllers/early-access.ts:40`, reached on every `POST /api/early-access` request that passes email-format validation. That call upserts the address into the Mailchimp audience with the `EARLY_ACCESS` tag (mailchimp.ts:897-905), waits 3 seconds, creates a new one-off "regular" campaign segmented to that one address (920-942), uploads the generated HTML (948), and calls `campaigns.send` (949). Mailchimp then delivers it.

Precisely:

- The email is **not** triggered by a Mailchimp automation or welcome journey — the backend builds and fires a fresh campaign per signup.
- The email is **not** triggered by creating an Early Access record as such. It is triggered by the *HTTP request to the public endpoint*. A record created through the admin Content Manager sends nothing, because the trigger is in the content-API controller and there is no lifecycle hook.
- The email is **not** conditional on the record being new. It fires on every accepted request, including repeat submissions of an address already on the list — which is the one clear defect this audit found.
- When Mailchimp fails or is unconfigured, the entry is still saved, the error is written only to `console.error`, no retry occurs, and the API still answers `200` with `message: 'Early access email sent'`.

---

## J. Recommended next task

**Move the Early Access notification to a lifecycle-backed, at-most-once trigger with an honest API response — reusing the pattern already proven for Contact Form in this repository.**

Evidence-based scope, in priority order:

1. **Stop duplicate welcome emails** (`controllers/early-access.ts:40` is outside the `if (!existing)` guard, section G). Gate the send on a persisted marker, not on in-memory state, so it survives process restarts and concurrent requests — the Contact Form lifecycle's Strapi core-store record written *before* dispatch is the working precedent in this codebase.
2. **Make the trigger independent of the write path** (section B). Today the admin Content Manager creates rows that never reach Mailchimp. A content-type lifecycle at `src/api/early-access/content-types/early-access/lifecycles.ts` would cover every write path, and the controller call would then be removed to avoid double-sending.
3. **Stop reporting success for a failed send** (`controllers/early-access.ts:46-49`, section F). Return the real outcome, and switch `console.error` to `strapi.log.error` so failures land in the structured log with request context.
4. **Record failures and make them recoverable** (section F). There is no retry and no persisted failure state, so a Mailchimp outage silently loses signups; the address is left subscribed and tagged with no email ever sent.
5. **Replace the fixed 3-second indexing wait** (`mailchimp.ts:915`) with a check that the segment actually matches the recipient before calling `campaigns.send`, so a slow index cannot produce a "sent" campaign with zero recipients.
6. **Consider whether a per-signup campaign is the right mechanism at all.** One campaign object per subscriber accumulates indefinitely in the Mailchimp account and consumes campaign API quota. A Mailchimp transactional send, a classic welcome automation, or the Resend path already used for Contact Form would all avoid that; this is a design decision for the team, raised here only as evidence-based context.

This audit deliberately implements none of the above.

---

## Limitations

1. **Frontend not verified.** No frontend repository exists in the workspace — the parent directory `C:\Users\pc\Desktop\dgxx-backend\` contains only `digipowerX-backend`. The Early Access form's endpoint, payload shape, whether it calls Strapi directly or through a proxy, and whether any frontend API route independently sends email **could not be verified**. This is a backend-only audit and is not a complete frontend/backend audit.
2. **No runtime verification.** Per the read-only constraint, no Early Access form was submitted, no record created, no Mailchimp API call made and no email sent. Every finding is from static inspection of source plus the supplied screenshot.
3. **Mailchimp account state not inspected.** Whether the audience *also* has a welcome automation or customer journey configured inside Mailchimp cannot be determined from code, and verifying it would have required Mailchimp API calls that this task forbids. The codebase references none, and the screenshot's campaign name matches `mailchimp.ts:940` exactly, so the screenshotted email is attributable to the code path above with high confidence — but a second, Mailchimp-side email on the same contact event cannot be ruled out from the repository alone.
4. **Environment values not read.** Only variable names were collected. Whether `MAILCHIMP_FROM_NAME`, `MAILCHIMP_REPLY_TO` and `FRONTEND_URL` are actually set, or whether the screenshot's `DigiPowerX` / `ir@digipowerx.com` came from the environment or from the code fallbacks, was not determined — both produce the same observed result.
5. **`.env.example` not inspected.** A read of that file was blocked by this session's secret-handling guard; variable names in section E were sourced from application code instead, which is authoritative for what the code reads.
