# API: sign-in, messages, website, enquiries, helpdesk and privacy

For whoever builds the front end. Every path starts with `/api/v1`.

- Send JSON and `Authorization: Bearer <token>`, except where a route is marked public.
- One record comes back as `{ "data": {...} }`. A list adds `total`, `page`, `limit` and `totalPages`, and takes `?page=&limit=` (100 at most).
- An error is `{ "message": "...", "errors": [{ "field", "message" }] }`. Show `message` to the person.
- `202` means the change waits for a second person. It appears in `GET /approvals` for people who may decide it.
- Times are ISO 8601 in UTC. Show them in `Africa/Freetown`.

## Two-step sign-in

`POST /auth/login` has three possible answers:

| Answer | What to do |
|---|---|
| `{ token, user }` | Signed in |
| `{ token, user }` with `user.mfa.setupRequired: true` | Signed in, but staff rights are withheld. Open the setup page |
| `{ mfaRequired: true, mfaToken }` | Ask for a code, then call `/auth/mfa/verify` within 5 minutes |

`POST /super-admin/super-admin/login` answers the same way.

| Route | Body | Result |
|---|---|---|
| `POST /auth/mfa/verify` (public) | `mfaToken` and either `code` or `recoveryCode` | `{ token, user }` |
| `POST /auth/mfa/setup` | `password` | `data.secret`, `data.otpauthUrl`. Show the URL as a QR code drawn in the browser, never by an outside service |
| `POST /auth/mfa/enable` | `code` | `recoveryCodes` (shown once) and a **new** `token`. The old one stops working |
| `POST /auth/mfa/recovery-codes` | `code` | Ten new codes. The old ones stop working |
| `POST /auth/mfa/disable` | `password`, `code` | Refused if a role needs it |
| `POST /users/:id/mfa-reset` | `reason` | `202`. For someone who lost phone and codes |
| `PUT /users/roles/:code/require-mfa` | none | Makes another role need it, for example `lecturer` |

A refused staff request carries `code: "mfa_setup_required"` when two-step sign-in is the only thing missing. Every role needs it except `lecturer` and `librarian`. Anyone may turn it on. Five wrong codes lock the second step for 15 minutes.

## Mobile number

| Route | Body | Result |
|---|---|---|
| `POST /auth/phone/send-code` | none | Sends a code to the number on the profile. **409 until a text message provider is connected.** At most 5 a day |
| `POST /auth/phone/verify` | `code` | Works for 10 minutes, and only for the number it was sent to |

`GET /auth/me` returns `phoneVerified`. It turns false when the number changes. An applicant can submit with a verified email address or a verified number.

## Messages

| Route | Who | Notes |
|---|---|---|
| `GET /notifications/mine?unread=true` | Everyone | Inbox, with `unread` count |
| `POST /notifications/mine/:id/read`, `POST /notifications/mine/read` | Everyone | One, or all |
| `GET, PUT /notifications/preferences` | Everyone | `{ category, email }`. Only rows with `canChange: true` can change |
| `GET, PUT /consents/mine` | Everyone | `{ purpose, granted, details? }` for `sponsor_access`, `photo_testimonial`, `alumni_contact`. Withdrawing `sponsor_access` ends every parent or sponsor view at once; see [SPONSOR_ACCESS.md](SPONSOR_ACCESS.md) |
| `GET /notifications` | `messages.read` | Delivery log. Filters: `status` `channel` `category` `recipient` `broadcastId`. Message text is left out |
| `GET /notifications/channels` | `messages.read` | Which channels are connected |
| `GET /integrations` | `messages.read` | The same for payments, similarity checking and online classes |
| `POST /notifications/:id/retry` | `messages.read` | A failed message |
| `GET /message-templates` | Staff | Approved wording |
| `POST /message-templates`, `PATCH /message-templates/:id` | `templates.manage` | Goes for approval. The live wording stays until then |
| `GET /broadcasts` | Staff | Includes `delivery` counts |
| `POST /broadcasts/preview` | `messages.send` | `{ audience }` gives the number of people |
| `POST /broadcasts`, `PUT /broadcasts/:id` | `messages.send` | Draft |
| `POST /broadcasts/:id/submit`, `/cancel` | `messages.send` | Submit takes `reason` and returns `202` |
| `POST /broadcasts/emergency` | `messages.emergency` | Goes at once, with no second person. Audited |

```json
{ "title": "Open day", "category": "announcement", "channel": "email", "subject": "Open day on Saturday", "body": "Hello {{firstName}}, ...",
  "audience": { "type": "students", "campusId": "...", "cohortId": "..." }, "scheduledAt": "2027-02-01T09:00:00Z" }
```

| `audience.type` | May be narrowed by |
|---|---|
| `students` | `campusId` `programmeId` `intakeId` `cohortId` |
| `applicants` | `campusId` `programmeId` `intakeId` `stage` (application status) |
| `staff` | `role` `campusId` |
| `leads` | `campusId` `programmeId` `intakeId` `stage`. Must be `marketing`, so it reaches only people who agreed |
| `everyone` | nothing |

Email works once SMTP is set. **SMS and WhatsApp are not connected**: the College has no provider account, and the API refuses those channels. `registerProvider` in `notification.service.js` is the place to add one.

For other back-end modules: `notify(trx, userId, template, subject, body, { category })`. Categories: `admissions` `academic` `results` `finance` `service` `announcement`.

## Public website (no sign-in)

| Route | Returns |
|---|---|
| `GET /public/site` | Name, contacts, menu, social links, confirmed campuses, announcements. `accreditation` is `null` until management confirms the wording |
| `GET /public/programmes?search=&awardLevel=&campusId=&deliveryMode=` | Programme cards |
| `GET /public/programmes/:slug` | The page, `modules` from the approved curriculum and open `intakes` with dates, campus and application fee |
| `GET /public/{pages,news,events,stories,leadership,faqs,policies,resources,announcements}` | Lists. `?category=`; events take `?when=past` |
| `GET /public/{same}/:slug` | One item with `body` (safe HTML) and `seo`. A moved page answers 404 with `errors.redirectTo` |
| `GET /public/search?q=` | Matching items |
| `GET /public/redirects`, `GET /public/sitemap.xml` | For the web server. The sitemap uses `WEBSITE_URL` |
| `GET /public/preview/:token` | A draft, from a preview link |
| `POST /public/enquiries` | See below |
| `POST /public/complaints` | `subject`, `message`, optional `name` `email` `phone` `campusId`. Returns `reference` |
| `POST /public/events` | `{ events: [{ type, path, programmeId?, device?, referrerHost?, utm?, metric?, value?, consent?, visitId? }] }`, 20 at most |

```json
{ "firstName": "Mariama", "lastName": "Sesay", "phone": "079 000000", "email": "", "intakeId": "...", "message": "...",
  "privacyAccepted": true, "marketingConsent": false, "utm": { "source": "facebook", "campaign": "open-day" }, "website": "" }
```

An enquiry needs an email or a phone number. `website` is a trap for robots: hide the field from people and leave it empty. Leave the consent box unticked.

Visit types: `page_view` `programme_view` `whatsapp_click` `apply_click` `enquiry_start` `download` `web_vital` (`metric`: `LCP` `INP` `CLS` `FCP` `TTFB`). No address or account is stored, and `visitId` is dropped unless `consent` is `true`.

## Website management

Needs `web.edit`; routes marked **P** need `web.publish`.

| Route | Notes |
|---|---|
| `GET /website/content?type=&search=&archived=true` | `status`: `draft` `scheduled` `published` `expired` `archived`. `hasDraft` means unpublished changes |
| `POST /website/content` | `type`, `title`, optional `slug` `summary` `body` `coverMediaId` `seoTitle` `seoDescription` `noIndex` `sortOrder` `details`; `programmeId` for a programme |
| `GET, PATCH /website/content/:id` | Send `versionId` from your last read, and the API refuses to overwrite a colleague's change (409) |
| `POST .../preview-link` | `data.token`, good for 24 hours |
| `POST .../versions/:versionId/restore` | Copies an old version into the draft |
| `POST .../publish` **P** | `{ publishAt?, expiresAt? }`. Says what is missing in `errors` |
| `POST .../unpublish` `archive` `restore` **P** | Restoring gives a draft |
| `PUT .../slug` **P** | The old address redirects by itself |
| `GET, POST /website/media`, `PATCH /website/media/:id` | Multipart `file` (JPG, PNG or PDF, 5 MB at most) or `videoUrl`, with `kind` `title` `altText` `showsPeople` `consentNote` |
| `DELETE /website/media/:id` **P** | Deletes the file. Refused while a published page uses it |
| `GET /website/settings`, `PUT` **P** | `whatsappNumber` `admissionsEmail` `socialLinks` `navigation` `prospectusMediaId` |
| `POST /website/accreditation` **P** | `{ text, evidence }`. The Principal confirms it |
| `GET /website/redirects`, `PUT` **P**, `DELETE ?fromPath=` **P** | |
| `GET /website/analytics?from=&to=` | Needs `web.analytics` |

| Type | `details` (`*` needed to publish) |
|---|---|
| `programme` | `learningOutcomes` `assessment` `careerPathways` `timetable` `scholarships` `fees` `entryRequirements` (all HTML) `prospectusMediaId` |
| `event` | `startsAt*` `endsAt` `location*` `campusId` `registrationUrl` |
| `story` | `personName*` `consentNote*` (never public) `programmeId` |
| `leader` | `position*` |
| `news`, `faq` | `category` |
| `policy` | `policyVersion` `effectiveFrom` |
| `resource` | `category` `mediaId` `linkUrl` |
| `announcement` | `level` (`info` `important` `emergency`) `linkUrl` |

The pages the brief lists exist as empty drafts. They need the College's own text.

## Enquiries

| Route | Permission | Notes |
|---|---|---|
| `GET /leads` | `leads.read` | `stage` `source` `programmeId` `campusId` `intakeId` `campaignId` `assignedTo` (`me`, `nobody` or an id) `due=true` `from` `to` `search` |
| `GET /leads/:id` | `leads.read` | With `activities`, `marketingConsent` and `whatsappLink` |
| `POST /leads` | `leads.manage` | `firstName` `lastName` `email` or `phone`, `source`. Answers 409 with `errors.leadId` if the person is already there |
| `PATCH /leads/:id` | `leads.manage` | Details, `followUpAt`, `followUpNote` |
| `PUT /leads/:id/stage` | `leads.manage` | `new` `contacted` `counselling` `not_proceeding` (with `reason`) |
| `POST /leads/:id/activities` | `leads.manage` | `type` (`note` `call` `whatsapp` `email` `sms` `meeting`) `direction` `outcome` `body` `followUpAt` |
| `POST /leads/:id/messages` | `leads.manage` | `{ template, channel }`. `email` is sent; `whatsapp` returns a `link` that opens WhatsApp with the text ready |
| `PUT /leads/:id/assignee`, `POST /leads/:id/merge` | `leads.assign` | `{ userId }`, `{ intoId }` |
| `GET /leads/stats`, `GET /leads/export` | `leads.read`, `leads.export` | Conversion by source, campaign, programme and officer; CSV |
| `GET, POST /leads/campaigns`, `PATCH /leads/campaigns/:id` | `campaigns.manage` | `code` is the `utm_campaign` value |

When someone applies with the same email address, their enquiry is linked and its stage follows the application up to `registered`. Staff limited to a campus or programme do not see enquiries that name none, unless assigned to them.

## Helpdesk and cases

| Route | Who |
|---|---|
| `GET /tickets/categories`, `GET /tickets/mine`, `POST /tickets` (`category` `subject` `message`) | Everyone |
| `GET /tickets/:id`, `POST /tickets/:id/messages` (`message`, optional multipart `file`), `GET .../messages/:messageId/file`, `POST .../close` | The requester and the people handling it |
| `GET /tickets?status=&category=&priority=&owner=me&overdue=true` | Handlers |
| `PATCH /tickets/:id`, `PUT .../assignee`, `PUT .../access` (`userIds`), `POST .../escalate` (`reason`), `.../resolve` (`resolution`); `internal: true` on a message | Handlers |

Welfare, complaints, grievances and appeals are confidential. Only people with that exact right, the owner, and people let into that one case can open them; each opening is audited and emails carry no details. A person never handles their own request.

## Personal data

| Route | Who |
|---|---|
| `GET /privacy/my-data` | Everyone: a copy of their own data |
| `GET /privacy/requests/mine`, `POST /privacy/requests` (`kind`: `access` `correction` `erasure` `objection`) | Everyone |
| `GET /privacy/requests`, `POST /privacy/requests/recorded`, `GET .../:id/export`, `POST .../:id/close`, `POST .../:id/erase` | `privacy.manage` |

Erasing needs a second person, and is refused for students, staff and anyone with a submitted application.

## Permissions by role

| Role | Gains |
|---|---|
| `communications_officer` (new) | Website, media, analytics, campaigns, group messages, templates; reads enquiries |
| `welfare_officer` (new) | Welfare cases |
| `principal` | All of the website, approvals for messages, accreditation and erasure, emergency notices, helpdesk oversight, confidential cases |
| `admissions_manager` / `admissions_officer` | Enquiries; the manager also assigns, merges, exports, runs campaigns and approves messages |
| `registrar` | Personal data requests, academic helpdesk |
| `super_admin`, `it_support` | IT helpdesk, delivery log. No access to confidential cases |
