# API contract

Base URL: `https://<host>/api/v1`
Interactive reference: `GET /api/docs` (Swagger UI), `GET /api/docs-json`.

This document covers the parts a client author needs that Swagger does not
express well: the envelope, the headers, the error codes to branch on, and the
handful of places where this backend and the shipped mobile app had to be
reconciled.

---

## 1. Envelope

### Success

```json
{
  "success": true,
  "data": { },
  "meta": { "requestId": "01JC…" }
}
```

Paginated endpoints put the page under `data`:

```json
{
  "success": true,
  "data": {
    "items": [ ],
    "meta": {
      "page": 1, "pageSize": 20, "total": 137,
      "totalPages": 7, "hasNext": true, "hasPrevious": false
    }
  },
  "meta": { "requestId": "01JC…" }
}
```

### Error — and why it has two shapes

```json
{
  "success": false,
  "error": {
    "code": "ACCESS_EXPIRED",
    "message": "Your access to this course has ended",
    "fields": null,
    "details": { "accessState": "EXPIRED" }
  },

  "statusCode": 403,
  "code": "ACCESS_EXPIRED",
  "message": "Your access to this course has ended",
  "errors": null,
  "requestId": "01JC…",
  "timestamp": "2026-08-21T09:14:02.881Z",
  "path": "/api/v1/courses/abc"
}
```

**The conflict.** The backend specification asks for a nested
`{ success, error: { code, message } }`. The mobile app was built first and its
`toApiError(status, body)` reads `code`, `message`, `errors` and `requestId`
from the **top level** of the body.

**The resolution.** Error bodies carry both. The nested object and the flat
mirror are populated from the same source values in one place
(`src/common/filters/all-exceptions.filter.ts`), so they cannot drift apart.
The cost is a few dozen bytes on error responses only; the benefit is that
neither the spec nor the shipped app had to be broken, and no mobile change is
required to read errors correctly.

If you are writing a new client, prefer the nested `error` object.

### Rules for clients

- **Branch on `code`, never on `message`.** Messages are for humans and get
  reworded.
- An unknown `code` should fall back to a generic message rather than crashing.
- `requestId` is worth surfacing in a support screen; it is the join key into
  the server logs.
- Stack traces never appear in production responses.

---

## 2. Headers

### Sent by the client

| Header | When | Why |
| --- | --- | --- |
| `Authorization: Bearer <access>` | every authenticated request | — |
| `X-Device-Id` | **every** request from the app | device binding; protected content is refused without it |
| `X-Device-Platform` | login and registration | `ios` \| `android` |
| `X-Device-Model`, `X-Device-Name`, `X-Device-Os` | login and registration | shown in the student's device list |
| `X-App-Version`, `X-App-Build` | every request | minimum-version enforcement, diagnostics |
| `X-Device-Integrity` | protected requests | client-reported jailbreak/root/hook signal |
| `Accept-Language: ar` \| `en` | every request | localises notifications and messages |
| `X-Request-Id` | optional | echoed back; use your own correlation id if you have one |
| `Idempotency-Key` | payment initiation | safe retries |

`X-Device-Id` is an opaque value the app generates once and keeps in the
Keychain/Keystore. It is never derived from a hardware identifier, and the
server stores it hashed-by-convention as `Device.deviceKey`.

### Returned

`X-Request-Id` on every response; `Retry-After` on 429.

---

## 3. Authentication

```
POST /auth/register        → { user, tokens, device }
POST /auth/login           → { user, tokens, device }
POST /auth/refresh         → { tokens }
POST /auth/logout          → { ok }
POST /auth/logout-all      → { ok, sessions }
GET  /auth/me              → { user }
GET  /auth/session         → { session, device }
GET  /auth/sessions        → [ { session } ]
POST /auth/password        → { ok }              (staff only: change own password)
```

Access tokens last 15 minutes; refresh tokens 30 days and **rotate on every
use**. Presenting a refresh token that has already been exchanged revokes the
entire token family — that is reuse detection, and it means a stolen token
gets both the attacker and the victim signed out, which the victim notices.

Three things are re-checked on **every** authenticated request, not just at
sign-in:

- the session still exists and is `ACTIVE` (covers logout and admin revocation)
- the account is still `ACTIVE` (covers mid-session suspension)
- the token predates no credential change (covers password reset)

So revocation takes effect within one request, not one token lifetime.

**Student passwords are administered, never self-service.** This is a product
decision, not a missing feature. A student cannot change their own password
(`POST /auth/password` answers a student `403 INSUFFICIENT_ROLE`) and cannot
recover it: there is no forgot-password, OTP, e-mailed link or reset token
anywhere in the system. A student who forgets their password, or needs it
changed, contacts the administration through the support channels the apps
show; a MASTER or ADMIN verifies their identity and sets a new password with
`PUT /admin/users/:id/password` (the dashboard's student drawer → *Reset
password*). That revokes every session and refresh token, clears any sign-in
lockout and writes a `PASSWORD_RESET` audit row with the acting administrator
and the note. `POST /auth/password` remains for MASTER, ADMIN and TEACHER
accounts; it revokes every session of the account, the calling one included.

**Password policy** (`src/modules/auth/password-policy.ts`) — applies whenever a
password is set by an administrator or a staff member: administrative reset, staff
creation, staff self-change. Sign-in does not apply it, so an older password
keeps working. Registration still uses its earlier rule (8+ characters, upper,
lower, digit) until every student client mirrors this policy.

- 8–128 characters, never trimmed or otherwise altered;
- an uppercase and a lowercase Latin letter, or an Arabic letter (Arabic has
  no case, so one Arabic letter counts as both);
- a digit, Western `0-9` or Arabic-Indic;
- not trivially guessable: not a well-known password (`Password1`,
  `Qwerty123`, …), at least five different characters, and not a number with a
  letter or two attached (`Aa123456`).

A rejected password is `422 VALIDATION_ERROR` with the reason on the field.

---

## 4. Endpoint map

Paths match the mobile app's `Endpoints` object exactly. Where the app's map
and this backend differ, it is called out.

### Catalogue and profile

```
GET  /catalog/universities                              public
GET  /catalog/universities/:id/faculties                public
GET  /catalog/faculties/:id/departments                 public
GET  /catalog/academic-years                            public

GET   /profile                                          own profile
PATCH /profile                                          update allowed fields
PUT   /profile/avatar                                   presigned upload
```

> **Note.** There is no `/profile/password`. `/profile` is profile data only,
> and students cannot change their password at all — see §3.

### Courses

```
GET /home/feed
GET /courses                     ?page&pageSize&q&universityId&facultyId&academicYearId
GET /courses/mine
GET /courses/:id
GET /courses/:id/sections        the dynamic structure, in configured order
GET /courses/:id/progress
GET /courses/:id/attachments
POST /courses/:id/enroll         { method: FREE | PAYMENT | CODE | ADMIN_APPROVAL }
POST /courses/:id/redeem         { code }
```

`POST /courses/:id/redeem` never spends a card on nothing. `409 ALREADY_ENROLLED`
means the card was **not** used, in two cases:

- the student holds the whole course, live (any card for it); or
- a PART or SECTION card would unlock nothing new — the student already holds
  every section the card carries and, for a PART card, the part itself.

The second check runs inside the redemption transaction, before the card is
consumed. A card still redeems when it gives the student anything at all: no
enrollment yet, an enrollment that is not live (pending, revoked, expired), a
section not yet held, a part not yet held, or — a renewal — an access end date
the card would remove or move later by at least one day. Whole-course and
teacher cards are unchanged.

`GET /courses/:id` includes an `access` object the app renders directly:

```json
{
  "access": {
    "state": "ACTIVE",
    "expiresAt": "2027-02-14T00:00:00.000Z",
    "enrolledAt": "2026-08-18T10:03:11.000Z",
    "availableMethods": ["PAYMENT", "CODE"]
  }
}
```

`state` is one of `NOT_ENROLLED · PENDING_APPROVAL · PENDING_PAYMENT · ACTIVE ·
EXPIRED · REVOKED · ARCHIVED` — the same union the app declares.

**Sections are whatever the course was configured with.** Three sections named
after a midterm, five units, four parts — the client renders the list it
receives and must not assume a count, an ordering convention, or a naming
scheme.

### Lessons and progress

```
GET  /lessons/:id
POST /lessons/:id/complete       manual-completion rules only
POST /progress                   { lessonId, positionSeconds, watchedSeconds }
POST /progress/batch             offline flush, ≤100 lessons
GET  /progress/continue-watching
GET  /progress/lessons/:lessonId
```

Progress percent is **monotonic** — re-watching a finished lesson never lowers
it — and `watchedSeconds` is clamped server-side to 900 per report, so a client
cannot mint watch time.

**Free previews** (`isPreview` lessons and documents) open without an
enrolment only while their course is `PUBLISHED`. A `HIDDEN`, `DRAFT`,
`SUSPENDED`, archived or deleted course previews nothing to a student who is not
already entitled. The same rule applies to `GET /lessons/:id`,
`GET /lessons/by-video/:videoId`, the playback ticket and each heartbeat, and the
attachment ticket.
That refusal carries no `courseId` in `details` when the student holds no
enrolment in the course, so a lesson id never confirms that an unlisted course
exists. Enrolled students of a `HIDDEN` course keep full access through these
routes.

### Playback

```
POST   /playback/videos/:videoId/ticket     the authorization chain
POST   /playback/tickets/:ticketId/heartbeat
DELETE /playback/tickets/:ticketId          release the concurrency slot
POST   /playback/security-events            client capture/integrity telemetry

GET /playback/manifest/:ticketId/master.m3u8   served to the player
GET /playback/manifest/:ticketId/:height.m3u8
GET /playback/keys/:ticketId                   AES-128 key, live tickets only
GET /playback/tickets/:ticketId/state          edge Worker liveness probe
```

#### Per-video play limit and admin overrides

`GET /playback/videos/:videoId/allowance` returns `{ used, limit, remaining }`
for the signed-in student. `limit` is the global `PLAYBACK_MAX_PLAYS_PER_VIDEO`
(3) unless an administrator set a custom limit for this student and video, and
`used` counts only plays started since the administrator's last reset. A refusal
is `VIDEO_WATCH_LIMIT_REACHED` (403) with `details: { used, limit }`. Free
preview lectures and staff are never counted. Clients need no change: the figures
are always computed on the server.

Administrator endpoints (`ADMIN` and `MASTER` only; anyone else gets 403
`INSUFFICIENT_ROLE`). Every change is written to `audit_logs` with
`entity = "watch_limit"`.

```
GET  /admin/watch-limits/courses/:courseId/students/:userId
POST /admin/watch-limits/courses/:courseId/students/:userId/videos/:videoId   { action, amount? }
POST /admin/watch-limits/courses/:courseId/students/:userId/bulk             { action, amount? }
GET  /admin/watch-limits/courses/:courseId/reset-preview?restoreDefault=false
POST /admin/watch-limits/courses/:courseId/reset                              { confirm: true, restoreDefault? }
```

| `action` | `amount` | Effect |
| --- | --- | --- |
| `ADD_PLAYS` | 1–100 | Remaining goes up by exactly `amount`. |
| `SET_REMAINING` | 0–100 | Exactly `amount` plays are left. |
| `RESET_USED` | — | Used becomes 0. The custom limit is kept. History is not deleted. |
| `RESTORE_DEFAULT` | — | The custom limit is removed. Used is unchanged. |

The student must hold an enrolment on the course (404 otherwise) and the video
must be attached to a lecture of that course (404). Per-video changes to a free
preview or to a video outside the student's section access answer 409 `CONFLICT`.
The bulk endpoint applies to every video the student can open in this course.
The course reset covers every student with an enrolment on the course, on that
course's non-preview videos only, and keeps custom limits unless
`restoreDefault` is true. Repeating any reset changes nothing.

The liveness probe is for the media Worker only, which sends the
`EDGE_LIVENESS_SECRET` value in `x-edge-secret`. With the right secret it is not
throttled. Once `EDGE_LIVENESS_ENFORCE=true`, anyone else gets a 401.

Ticket response:

```json
{
  "ticketId": "tkt_…",
  "manifestUrl": "https://api…/playback/manifest/tkt_…/master.m3u8?…",
  "playbackHeaders": { },
  "drm": { "scheme": "none", "licenseUrl": null, "certificateUrl": null, "licenseHeaders": {} },
  "watermark": {
    "primary": "Youssef Ahmed Mahmoud Salem",
    "secondary": "ID: 4F2A9C11",
    "sessionTag": "K3X9QW7ZP2MN4A6B",
    "opacity": 0.35,
    "moveIntervalSeconds": 7
  },
  "captions": [],
  "expiresAt": "2026-08-21T09:19:02.000Z",
  "ttlSeconds": 300,
  "resumePositionSeconds": 412,
  "streamSessionId": "…",
  "heartbeatIntervalSeconds": 30
}
```

Notes for the player:

- **The watermark text is composed server-side.** The client renders it; it
  does not supply it. That is what preserves the mark's forensic value against
  a patched app.
- **No permanent or direct media URL is ever returned.** No `.mp4`, no bucket
  hostname, no source key. Anything of that shape appearing in a ticket is a
  bug.
- Heartbeats keep the concurrency slot alive and can return
  `{ terminate: { reason } }`, which the player must obey by stopping playback.
- Failing to call `DELETE /playback/tickets/:id` on teardown leaves the slot
  held until the grace period expires, which locks the student out of their own
  next video for up to 90 seconds.

### Attachments

```
GET /attachments/:id/ticket      short-lived signed URL
GET /lessons/:lessonId/attachments
```

### Library (students)

Academic eligibility (university + faculty + department scope) comes from the
student's own profile and is always enforced. Nothing is discoverable or
purchasable while `LIBRARY_STOREFRONT_ENABLED` is off. Full rules and the
authorization matrix: `docs/LIBRARY.md`.

The signed document URL can be refused by the media Worker: 403 when the ticket
is dead, 503 (`x-deny-reason: ticket_unverifiable`) when it could not be checked.
Clients ask `POST /library/parts/:id/open` again rather than retrying the URL.

```
GET  /library/materials?q&academicYearId&subjectId&page&pageSize
     items[]: { id, title, titleAr, description, coverUrl, subject,
                academicYear {id,name,nameAr,kind} | null,
                academicYears[] {id,name,nameAr,kind},
                partCount, packageCount, ownedPartCount, priceFrom, priceTotal }
     (universityId/facultyId are no longer accepted — 422)
     academicYears: every year/level the material is filed under, in ladder
     order; empty means "all years". academicYear is its first entry, kept for
     clients that predate the list. The academicYearId filter matches a
     material filed under that rung OR under none — it narrows the eligible
     list and never widens it (the year is a browsing filter, not a rule).
GET  /library/materials/:id
     view: FULL  -> parts[] { …, price, access, ownedSince }, packages[] { …, access }
     view: OWNER -> parts[] { …, access: OWNED, ownedSince }, packages: []  (no prices)
     404 NOT_FOUND for anything the student may not see
GET  /library/me            items[] { …, status: READABLE | WITHDRAWN }
GET  /library/me/purchases
POST /library/quote         { kind: PART | PACKAGE, targetId } — same errors as purchase
POST /library/purchase      { kind: PART | PACKAGE, targetId }
POST /library/parts/:id/open  signed URL (tid lib_… owned / libp_… preview) + watermark
```

`access` per part — what the student can do now, first match wins:
`OWNED | PREVIEW | REVOKED | PURCHASABLE | UNAVAILABLE`; and, independently,
`ownership` per part — what the student holds: `OWNED | REVOKED | NONE`
(always `OWNED` in the owner view). A revoked part that is still an eligible
free preview answers `access: PREVIEW, ownership: REVOKED` (Decision B);
opening it mints a preview (`libp_`) ticket, never an owned one. Per package:
`OWNED | PURCHASABLE | UNAVAILABLE`. The booleans `owned`,
`purchasable`, `isPreview`, `fullyOwned` and `available` are deprecated mirrors,
kept only until the clients read `access`/`status`.

### Notifications

```
GET    /notifications                 ?page&pageSize&unread
GET    /notifications/unread-count
POST   /notifications/:id/read
POST   /notifications/read-all
GET    /notifications/preferences
PUT    /notifications/preferences
POST   /notifications/devices         register a push token
DELETE /notifications/devices/:token
```

Notification rows store both languages, so switching the app to Arabic
retranslates existing items. Security and administrative messages ignore
notification preferences — a student must always be told their device binding
changed.

### Search

```
GET /search              ?q&type=course|lesson|teacher&page&pageSize   public
GET /search/suggestions  ?q                                            public
```

### Devices

```
GET  /devices
GET  /devices/current
POST /devices/change-request     { reason }
```

### Meta

```
GET /meta/health         liveness: database only
GET /meta/health/deep    database + Redis + storage
GET /meta/app-config     minimum version, playback params, feature flags
```

`/meta/health` deliberately checks only the database. A liveness probe that
fails on a Redis blip causes a restart loop, turning a partial outage into a
total one. Use `/meta/health/deep` for monitoring, not for orchestration.

### Staff

```
GET/POST/PATCH  /admin/users …            master, admin
PUT             /admin/users/:id/password  password reset on a student's behalf
GET/POST/PATCH  /admin/courses …           master, admin, assigned teachers
POST            /admin/courses/:id/price   append a new price version
GET             /admin/courses/:id/price-history
POST            /admin/courses/:id/publish | /unpublish | /archive | /restore
POST            /admin/courses/:id/teachers
GET/POST        /admin/codes …
GET             /admin/payments            POST …/:id/confirm | /:id/refund
GET/POST        /admin/enrollments …
GET             /analytics/overview | /courses/:id | /revenue | /teachers/:id/earnings
GET             /audit
GET             /sessions/active | /sessions/users/:id      DELETE /sessions/:id
GET             /master/overview | /master/settings         POST /master/sessions/revoke-all
```

---

## 5. Error codes

Grouped by what a client should *do*, which is more useful than grouping by
HTTP status.

### Retry may help

| Code | Status | Meaning |
| --- | --- | --- |
| `RATE_LIMITED` | 429 | Back off; honour `Retry-After` |
| `MAINTENANCE` | 503 | Show the maintenance screen |
| `SERVER_ERROR` | 500 | Retry once, then surface |

### Re-authenticate

| Code | Status | Meaning |
| --- | --- | --- |
| `UNAUTHORIZED` | 401 | Missing or malformed token |
| `SESSION_EXPIRED` | 401 | Refresh, then retry once |
| `INVALID_CREDENTIALS` | 401 | Wrong phone or password |

Only these three ever return 401, precisely so the app's "refresh once, then
sign out" interceptor cannot be triggered by a problem a new token would not
fix.

### Account state

| Code | Status |
| --- | --- |
| `ACCOUNT_DISABLED` | 403 |
| `ACCOUNT_PENDING` | 403 |
| `PHONE_ALREADY_REGISTERED` | 409 |

### Device — recoverable in-app, never a sign-out

| Code | Status | The screen to show |
| --- | --- | --- |
| `DEVICE_NOT_AUTHORIZED` | 403 | "Request a device change" |
| `DEVICE_CHANGE_PENDING` | 403 | "Your request is being reviewed" |
| `DEVICE_LIMIT_REACHED` | 403 | Device list with a change option |
| `DEVICE_INTEGRITY_FAILED` | 403 | "This device cannot play protected content" |

### Access

| Code | Status |
| --- | --- |
| `NOT_ENROLLED` | 403 |
| `ACCESS_EXPIRED` | 403 |
| `ENROLLMENT_PENDING` | 403 |
| `PAYMENT_REQUIRED` | 402 |
| `COURSE_ARCHIVED` | 403 |
| `COURSE_NOT_AVAILABLE` | 403 |
| `ALREADY_ENROLLED` | 409 |
| `LIBRARY_NOT_AVAILABLE` | 403 — only to an owner of an out-of-scope material, trying to buy |
| `LIBRARY_ENTITLEMENT_REVOKED` | 403 — the part (or a package item) was revoked; no debit |

### Codes and payment

| Code | Status |
| --- | --- |
| `INVALID_CODE` | 400 |
| `CODE_ALREADY_USED` | 409 |
| `PAYMENT_FAILED` | 402 |

### Playback

| Code | Status | Meaning |
| --- | --- | --- |
| `VIDEO_NOT_READY` | 409 | Still transcoding — poll `/videos/:id/status` |
| `VIDEO_UNAVAILABLE` | 404 | Missing, failed or withdrawn |
| `PLAYBACK_DENIED` | 403 | Chain refused for a reason not covered above |
| `PLAYBACK_TICKET_EXPIRED` | 410 | Request a new ticket |
| `CONCURRENT_STREAM_LIMIT` | 409 | Already streaming elsewhere |
| `CAPTURE_DETECTED` | 403 | This playback session was ended |
| `VIDEO_WATCH_LIMIT_REACHED` | 403 | No plays left on this video (`details: { used, limit }`) |

### Authorization

`FORBIDDEN` · `INSUFFICIENT_ROLE` · `NOT_COURSE_TEACHER` · `CANNOT_MODIFY_MASTER` — all 403.

### Validation

`VALIDATION_ERROR` (422) carries per-field messages:

```json
{
  "code": "VALIDATION_ERROR",
  "message": "Request validation failed",
  "errors": { "phone": ["must be a valid Egyptian mobile number"] },
  "error": { "code": "VALIDATION_ERROR", "fields": { "phone": ["…"] } }
}
```

Apply `errors` (or `error.fields`) directly onto form fields; the keys are the
DTO property paths.

---

## 6. Pagination

`?page=1&pageSize=20`. `pageSize` is hard-capped at 100 server-side — a client
asking for 10 000 receives 100, not an error. Offset pagination is used
throughout; the datasets are administrative and bounded, and keyset pagination
would complicate the sort options for no measurable gain at this scale.

---

## 7. Localisation

Send `Accept-Language: ar` or `en`.

The backend returns both variants where a row stores both (`title` /
`titleAr`), so the app can switch language without refetching, and localises
generated strings — notification titles, some messages — by the header. Error
`message` values are English developer strings; the app maps `code` to its own
translated copy rather than displaying `message` directly.

The API is direction-agnostic. RTL is entirely a client concern.

---

## 8. Rate limits

| Endpoint group | Limit |
| --- | --- |
| Default | 120 requests / 60 s |
| `/auth/login`, `/auth/register`, `/auth/refresh` | 10 / 60 s |
| `/courses/:id/redeem`, `/codes/validate` | 10 / 60 s |
| `POST /playback/videos/:id/ticket` | 60 / hour per student |

Authenticated requests are bucketed by user id, anonymous ones by IP, and
credential endpoints additionally by the submitted phone — so one attacker
behind a NAT cannot exhaust the limit for everyone else on that address, and
password spraying across many accounts still trips it.

---

## 9. Compatibility notes

Recorded here so a client author does not rediscover them.

1. **Both error shapes are emitted.** Documented in §1. Do not remove the flat
   mirror while the current mobile build is in the field.
2. **No student password change.** `POST /auth/password` is staff-only and
   there is no `/profile/password`. The student apps route password help to
   the administration.
3. **Video ids are real ids.** The app's player route currently derives a video
   id by stripping a `v-` prefix from a mock identifier. Real ids come from the
   lesson payload's `video.id`.
4. **`DELETE /playback/tickets/:id` is not optional.** It releases the
   concurrency slot.
5. **`X-Device-Id` on every request.** Not only on login. Protected content is
   refused without it, and the refusal is recorded as a security event.

---

# Appendix — Admin dashboard additions (phase 4)

Everything in this appendix was added for the Admin & Teacher Dashboard. All of
it is **additive**: no existing route changed shape, no existing field was
removed or retyped, and the mobile app needs no change to keep working.

## New endpoints

### Platform settings

| Method | Path | Roles | Notes |
| --- | --- | --- | --- |
| `GET` | `/admin/settings` | ADMIN, MASTER | Returns every known key, defaults filled in |
| `PUT` | `/admin/settings` | ADMIN, MASTER | Partial update; unknown keys and out-of-range values are rejected per field |

`PUT /master/settings` is unchanged and remains master-only for arbitrary keys
(`minimumAppVersion`, `maintenanceMode`, `supportContacts`). The new controller
exposes only the curated, validated subset the dashboard renders.

Keys, with the default that reproduces pre-settings behaviour:

```
student.deviceLimit               1       (falls back to DEVICE_LIMIT_PER_STUDENT)
student.allowAcademicYearChange   false
teacher.canDeleteLectures         false
teacher.canDeleteVideos           false
teacher.canEditVideoUrls          false
teacher.canEditCoursePrices       false
contact.phone / whatsapp / facebook / email   ""
```

### Access codes

| Method | Path | Roles | Notes |
| --- | --- | --- | --- |
| `GET` | `/admin/code-batches` | ADMIN, MASTER | One row per generation run |
| `GET` | `/admin/code-batches/:batchId/codes` | ADMIN, MASTER | Every card in a batch, unpaginated (backs the Excel export) |

`POST /admin/codes/generate` accepts new optional fields — `targetType`
(`COURSE` \| `SECTION` \| `TEACHER`), `sectionId`, `teacherId`, `batchName`,
`priceAmount`, `currency`. Omitting them behaves exactly as before.

`GET /admin/codes` accepts new optional filters `sectionId`, `teacherId`,
`targetType`, and each row gained `serial`, `targetType`, `targetName`,
`section`, `teacher`, `batchName`, `amount`, `currency`.

### Support

| Method | Path | Roles |
| --- | --- | --- |
| `POST` | `/support/tickets` | STUDENT |
| `GET` | `/support/tickets` | STUDENT |
| `GET` | `/support/tickets/:id` | STUDENT (own only) |
| `POST` | `/support/tickets/:id/messages` | STUDENT (own only) |
| `GET` | `/admin/support/counters` | ADMIN, MASTER |
| `GET` | `/admin/support/tickets` | ADMIN, MASTER |
| `GET` | `/admin/support/tickets/:id` | ADMIN, MASTER |
| `POST` | `/admin/support/tickets/:id/reply` | ADMIN, MASTER |
| `PATCH` | `/admin/support/tickets/:id` | ADMIN, MASTER |

Messages are append-only. Internal notes (`isInternal`) are stripped from every
student-facing read.

### Subjects

| Method | Path | Roles |
| --- | --- | --- |
| `GET` | `/subjects` | public |
| `GET` | `/subjects/:id` | ADMIN, MASTER |
| `POST` | `/subjects` | ADMIN, MASTER |
| `PATCH` | `/subjects/:id` | ADMIN, MASTER |
| `DELETE` | `/subjects/:id` | ADMIN, MASTER (deactivates; never a hard delete) |

### Analytics

| Method | Path | Roles | Notes |
| --- | --- | --- | --- |
| `GET` | `/analytics/dashboard` | ADMIN, MASTER | Everything the Statistics screen shows, in one request |
| `GET` | `/analytics/lessons/:lessonId/students` | staff | Per-student viewing data for one lecture |

`/analytics/overview` is unchanged.

### Users and logs

| Method | Path | Roles | Notes |
| --- | --- | --- | --- |
| `GET` | `/admin/users/teachers` | ADMIN, MASTER | Teachers with course and student counts |
| `GET` | `/audit/logins` | ADMIN, MASTER | Successful student sign-ins |

`GET /audit` was widened from MASTER to ADMIN + MASTER. The log itself remains
append-only — there is still no write, update or delete path for anyone.

`GET /admin/enrollments` accepts `q` and `sectionId`, and each row gained the
student's academic details, `coversAllSections`, `sectionIds` and `redemption`.

`GET /admin/courses` accepts `universityId`, `facultyId`, `academicYearId`,
`subjectId`, `sort` and `order`.

## Changed response shapes (additive only)

- `PublicUser` (every `/auth/me`, `/profile`, `/admin/users` response) gained
  `email`, `locale`, `lastLoginAt`, `updatedAt`. No field was removed.
- **Library years/levels (2026-11-10).** A material is filed under several
  years/levels (`library_material_academic_years`). `GET /library/materials`
  items and `GET /library/materials/:id` gained `academicYears[]`;
  `academicYear` is now the first entry of that list (null when empty). Admin:
  `POST/PATCH /admin/library/materials` accept `academicYearIds: string[]`
  (max 20; empty = all years) beside the still-accepted `academicYearId`, and
  the whole-audience rule counts either spelling; `GET
  /admin/library/materials/:id` gained `academicYearIds`,
  `audience.academicYears[]` and `hasCover`; list rows gained `academicYears[]`
  and `hasCover`; the list accepts `academicYearId` and `facultyId` filters.
  The column `library_materials.academicYearId` stays and mirrors the first
  linked rung.
- **Library departments per year/level (2026-11-12).** A `DEPARTMENTS`
  material filed under specific years lists its departments per year
  (`library_material_year_departments`). Admin `POST/PATCH
  /admin/library/materials` accept `yearScope` (`ALL_YEARS` |
  `SELECTED_YEARS`, optional, must agree with what else is sent) and
  `audienceMappings: [{ academicYearId, departmentIds[] }]` (max 20 groups;
  each group one year and at least one department; no year twice).
  `audienceMappings` stands for `departmentIds` (the union) and
  `academicYearIds`; if those are sent beside it they must agree. Without it,
  the previous payload still works: `departmentIds` + years = the same
  departments under every year. Refusals name
  `audienceMappings.<i>.academicYearId` or `audienceMappings.<i>.departmentIds`
  (422). Admin detail gained `yearScope`, `audienceMappings[]` and
  `audience.yearScope` / `audience.mappings[{ academicYear, departments[] }]`;
  `departmentIds` is the union. Admin list rows gained `yearScope`.
  Students: `GET /library/materials?academicYearId=` now matches a
  department-scoped material only when the student's department is listed
  under THAT year (plus "all years" materials and whole-college materials
  filed under it). Eligibility is unchanged: faculty + department (the union),
  never the student's own year. Student `academicYears[]` lists only the years
  the student finds the material under. No field was removed.
- **Public images (2026-11-10).** `GET /assets/<key>` (public, no auth, no
  signature) serves `thumbnails/courses/…`, `thumbnails/library/…` and
  `avatars/…` from the media bucket with `Cache-Control: public, immutable`
  and `Cross-Origin-Resource-Policy: cross-origin`; anything else is 404.
  Every `coverUrl`, `thumbnailUrl` and `defaultThumbnailUrl` for an R2 key
  is now such a URL (Cloudinary course images are unchanged). `avatarUrl` is
  resolved the same way when the stored value is an `avatars/…` key. The
  media gate never served these: it refuses unsigned requests.
- **Public images at the edge (2026-11-10).** With `PUBLIC_ASSET_BASE_URL`
  set, those URLs point at the media gate Worker instead
  (`<base>/<key>`, unsigned). The Worker serves only keys matching
  `^(thumbnails/(courses|library)|avatars)(/[A-Za-z0-9_-]+)+\.(jpe?g|png|webp)$`
  — the same pattern `/assets` now enforces — from its per-location cache
  (`x-asset-cache: HIT|MISS`), reading R2 only on a miss. Browser policy
  `public, max-age=31536000, immutable`; edge copy 1 day; a missing key is a
  404 cached 60 s. Approximate per-address limits (Cloudflare-observed IP):
  1200 requests/min overall, 120 cache misses/min; over either → 429 with
  `Retry-After: 60`. `/assets` itself (fallback, old URLs) answers HEAD and
  `If-None-Match` from object metadata and is limited to 300 requests/min per
  address in memory. Clients need no change: they render whatever URL they get.
- **Library cover upload.** `POST /storage/uploads/library-cover/content
  ?materialId&contentType` (admin, raw image body ≤ 10 MB) returns
  `{ objectKey, sizeBytes }`; register it as `coverKey` on the material.
  `coverKey` is now held to `thumbnails/library/<materialId>/` and must exist
  in storage; `null` clears the cover and deletes the object.
- `POST /codes/validate` gained `targetType`, `section`, `teacher`.
- `GET /meta/app-config` gained `features.academicYearSelfService`,
  `features.supportTickets` and a `teacher` block with the four switches.
  `device.limitPerStudent` now reads from platform settings, so the number the
  app is told matches the number login actually enforces. `support` merges the
  dashboard-managed contact fields with the existing `supportContacts` key,
  which still wins where it is set.

## Business rules introduced

**Code scope is frozen at generation.** A `COURSE` code records the sections
that exist at that moment; a `TEACHER` code records that teacher's courses at
that moment. Content added later is not unlocked by an older card. A `SECTION`
code unlocks exactly one section.

A code row with an empty `grantedSectionIds` is a **legacy** row issued before
snapshots existed and unlocks the whole course — an empty snapshot means "not
recorded", never "nothing". `test/code-scope.spec.ts` pins this down.

**Section-level entitlement.** `Enrollment.coversAllSections` defaults to
`true`, so every pre-existing enrolment is unchanged. Only a section-scoped
grant sets it false, and then `EnrollmentSectionGrant` lists what is unlocked.
Enforced in section listing, lesson detail, playback ticket issuance and
attachment tickets. Access is only ever widened by a new grant, never narrowed.

**Teacher capability switches** are checked *in addition to* the per-course
`CourseTeacher` flags: both must allow an action. Admin and master are never
subject to them.

## Video processing: three independent states (2026-11-17)

Additive. Existing fields keep their meaning; clients that ignore the new ones
behave as before. Background and rationale: `docs/DUAL_PIPELINE_INDEPENDENCE.md`.

### `POST /videos/:videoId/complete`

Answers **201 as soon as the source is verified in storage and the acceptance is
committed** - it no longer fails because the processing queue is unreachable.
Idempotent: a repeated call returns the same job ids and starts nothing.

```jsonc
{
  "videoId": "…", "status": "QUEUED", "jobId": "transcode:<videoId>:src<hash>", // null while undelivered
  "sourceSizeBytes": 8595609,
  "alreadyQueued": true,                       // only on a repeated call
  "upload": { "state": "VERIFIED", "sizeBytes": 8595609 },
  "gumlet": { "queued": true },                // false = accepted; queued automatically shortly
  "mobile": { "status": "QUEUED", "jobId": "mobile-hls:<videoId>:p1g1", "queued": true, "automatic": true },
  "workerOnline": false, "workerLastSeenAt": null, "workerCanTranscode": null
}
```

Errors: `400 UPLOAD_FAILED` (object missing, or its length differs from
`sizeBytes`) means the file must be sent again. `503 STORAGE_UNAVAILABLE` means
storage could not be asked - **do not re-upload**, call `complete` again. `422 VIDEO_FILE_UNUSABLE`
means the file arrived whole but has no usable video (sound only, almost no
picture, or cut before its index): show `message` as is, and have a **new** file
exported, because sending the same one again gives the same answer.

### `GET /videos/:videoId/status`

Three new blocks beside the existing fields:

| Block | Fields |
|---|---|
| `source` | `state` (`NONE` \| `UPLOADING` \| `VERIFIED`), `sizeBytes` |
| `gumlet` | `state` (`NOT_APPLICABLE` \| `WAITING_UPLOAD` \| `PENDING` \| `SUBMITTED` \| `PROCESSING` \| `READY` \| `FAILED`), `providerStatus`, `hasAsset`, `queued`, `error`, `updatedAt`, `drmVerified`, `canRetry` |
| `mobile` | existing `status`, `error`, `jobId`, `processingStartedAt`, `processedAt`, `renditions`; new `requestedAt`, `queued`, `attempts`, `trigger`, `progress` (0-100, up to a minute old), `active`, `paused`, `pauseReason` (administrators only), `automatic`, `canRetry`, and while waiting `workerOnline`, `workerLastSeenAt`, `workerCanTranscode` (the worker that runs MOBILE encodes) |

`status` (top level) remains the Gumlet/web lifecycle.

### `POST /videos/:videoId/retry` - retry Gumlet

Unchanged. Never reads or writes a mobile field.

### `POST /videos/:videoId/mobile/retry` - retry Mobile HLS

Body (optional): `{ "force": true }` - administrators only, to re-encode a
ladder that is already READY. Without it a READY video answers
`409 INVALID_STATE`. A video that is already queued or encoding keeps its job:
`{ "alreadyQueued": true }`. Response: `{ videoId, jobId, alreadyQueued, enqueued, workerOnline, … }`
where `enqueued: false` means the request is recorded and the job reaches the
queue on its own. Never reads or writes a Gumlet field.

`{ "supersede": true }` - administrators only (`403 FORBIDDEN` otherwise):
replaces a queued job that is still live with a NEW job (new generation id,
fresh attempts and stall budget, trigger `retry`). The old job is left in the
queue untouched and steps aside when it runs. Refused with `409 INVALID_STATE`
while the old job is being encoded, `503 QUEUE_UNAVAILABLE` when the queue does
not answer. Audited with `supersede: true` and `supersededJobId`.

**While an operator pause is in place** (`POST /videos/mobile/pause`), the
pause decides who may queue a mobile retry. This applies to every variant
(plain, `force`, `supersede`) and is checked on the server, so a direct API call
is held to the same rule as the dashboard:

| Pause flag | Who may retry |
|---|---|
| none | unchanged: anyone who can manage the course (`force`/`supersede` as above) |
| `scope: "all"` (or a flag with no scope) | **nobody**, `MASTER` included: `403 FORBIDDEN`, `details.reason = "full-pause"` |
| `scope: "historical"` | **`MASTER` only**: others get `403 FORBIDDEN`, `details.reason = "historical-hold"` |
| unreadable (Redis error) | nobody: `503 QUEUE_UNAVAILABLE`, `details.reason = "pause-unreadable"` |

A refused retry writes nothing (no row change, no job, no audit entry). The
existing checks come first: 404 for an unknown video, and the course-permission
403. `GET /videos/:id/status` reports `mobile.canRetry: true` only when this
actor's retry would be accepted now.

### `POST /videos/mobile/pause`

Body: `{ "reason"?: string, "scope"?: "all" | "historical" }`. `all` (default,
and what a pause without a scope has always meant) holds every mobile encode
and also pauses the mobile BullMQ queue (queue first, then the flag), so no job
is taken at all. `historical` holds only `migration` / `recovery` jobs (flag
first, then the queue is resumed if it was paused); new uploads and staff
retries keep running, and each held historical job is parked (delayed for
years) the one time it is taken.

Response: the pause state (`paused`, `reason`, `by`, `at`, `scope`) plus
`queuePaused` (boolean; `null` when the process has no mobile queue),
`parkedPromoted` (0) and `queueControl` (`queue` | `flag-only`, with a `note`
for `flag-only`). `503 QUEUE_UNAVAILABLE` when a queue step did not complete;
every step is idempotent, so the same request again finishes the transition.

### `POST /videos/mobile/resume`

Deletes the flag, then promotes every parked job (and only those: deferrals
and retry backoffs are left alone), then resumes the mobile queue. Same
response shape; `parkedPromoted` is the number of jobs released. This is the
only thing that resumes the queue: deleting the flag directly in Redis does
not, and the worker never resumes it on its own.

### `GET /videos/mobile/overview`

Adds `queuePaused` (BullMQ-level pause) and `parked` (historical jobs parked
behind a backlog hold); either is `null` when unknown.

### `GET /lessons/:id`, `GET /lessons/by-video/:videoId`

`video.status` is the Gumlet/web state, except for a native app
(`X-Device-Platform: android|ios`) when mobile delivery is `hls`: there it reads
`READY` if Gumlet's state is `FAILED` / `QUEUED` / `PROCESSING` **and** the
mobile ladder is READY - the lecture is playable by that client.

### `POST /playback/videos/:videoId/ticket`

A bound, `hls-aes128`-capable mobile device is now issued an HLS ticket for a
video whose mobile ladder is READY even when the Gumlet state is `FAILED`,
`QUEUED` or `PROCESSING`. Every other client and state is answered as before
(`VIDEO_NOT_READY`, `VIDEO_PROCESSING_FAILED`, `VIDEO_UNAVAILABLE`).
