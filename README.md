# PassPoint Backend

Express + TypeScript API for the PassPoint app, backed by PostgreSQL. It runs on Vercel with a Neon database.
It covers accounts (sign-up for every role, sign-in, choosing an
organisation/role, the profile, approvals) and the whole estate side: visitor
codes with time windows, the gate, the gate log, dashboard numbers, members
and notices; the whole school side: students, attendance, pickup passes, the
school gate and alerts; the whole event side: events, guest lists, the door and
the security team; and the super admin console.

## Running it

Nothing has to be installed for the database: a PostgreSQL comes with the
project and keeps its data in the `.pgdata` folder.

1. In one terminal, start the database and leave it open:

   ```bash
   npm install          # first time only
   npm run db:local     # PostgreSQL on port 5433
   ```

2. In a second terminal:

   ```bash
   npm run db:deploy    # creates/updates the tables
   npm run seed         # creates the super admin from .env
   npm run dev          # http://localhost:4000
   ```

Settings live in `.env` (see `.env.example`). The API refuses to start if a
secret is missing or too short.

| Command | What it does |
|---|---|
| `npm run dev` | Start with auto-reload |
| `npm run db:local` | Start the local database (leave the window open) |
| `npm test` | Run the tests against the separate `passpoint_test` database (starts the local database by itself if needed) |
| `npm run typecheck` | Type-check without building |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled server |
| `npm run db:migrate` | Create a migration after editing `prisma/schema.prisma` |
| `npm run seed:demo` | Rebuild the demo tester (every role, with sample estate data) |

## How accounts work

- **Organisation types and roles are fixed in code**:
  [src/config/organizationTypes.ts](src/config/organizationTypes.ts).
  Estate = 1, School = 2, Event = 3, each with its own roles.
- A **user** is one person with one login.
- A **membership** links a user to one organisation in one role. A user can
  have many.
- **Admin roles** (estate admin, school admin, event organizer) create a new
  organisation when they sign up. It stays `pending` until the super admin
  activates it.
- **Every other role** joins an existing, active organisation picked from a
  list, and stays `pending` until that organisation's admin approves it.
- An **event organiser** runs many events. **Event security** register for one
  specific event and work only that event's door.
- The admin fills the lists members pick from: an estate admin adds
  **streets and houses**, a school admin adds **classes**.

## Where the routes are

All routes are connected in [src/app.ts](src/app.ts). Every address starts
with `/api`. Errors always look like
`{ "error": { "code": "...", "message": "..." } }`; validation errors add
`details.fields` with one message per field.

### Sign-up, sign-in, profile

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/register` | Sign up (bodies below) |
| POST | `/api/auth/login` | Sign in: `{ "identifier": "email or phone", "password": "..." }` |
| GET | `/api/profile` | The signed-in user, the account in use, and all their accounts |
| PATCH | `/api/profile` | Edit profile; the fields allowed depend on the role (see "Editing the profile") |
| POST | `/api/profile/change-password` | `{ "currentPassword": "...", "newPassword": "..." }` |
| POST | `/api/profile/change-email` | `{ "newEmail": "...", "currentPassword": "..." }`. Emails a code to the new address. |
| POST | `/api/profile/change-email/confirm` | `{ "code": "123456" }` completes the change |
| POST | `/api/profile/photo` | Upload a profile picture (multipart field `photo`) |
| DELETE | `/api/profile/photo` | Remove the profile picture |
| GET | `/api/users/:userId/photo` | The picture itself (own, same organisation, or super admin) |
| POST | `/api/auth/verify-email` | `{ "code": "123456" }` confirms the email after sign-up |
| POST | `/api/auth/verify-email/resend` | Send the sign-up code again |
| POST | `/api/auth/forgot-password` | `{ "email": "..." }` emails a reset code (no login needed) |
| POST | `/api/auth/reset-password` | `{ "email": "...", "code": "123456", "newPassword": "..." }` (no login needed) |
| POST | `/api/auth/select-membership` | Choose or switch account: `{ "membershipId": 12 }` |
| POST | `/api/auth/refresh` | Swap a refresh token for a new token pair |
| POST | `/api/auth/logout` | Sign out of this device |
| POST | `/api/auth/logout-all` | Sign out of every device |

### Lists for the sign-up dropdowns (no account needed)

| Method | Path | Returns |
|---|---|---|
| GET | `/api/meta/organization-types` | The fixed types, their roles, and the school types |
| GET | `/api/estates?search=&page=` | Active estates: `id`, `name`, `address`, `city` |
| GET | `/api/estates/:estateId/streets` | That estate's streets: `id`, `name`, `houseCount` |
| GET | `/api/estates/:estateId/streets/:streetId/houses` | Houses on that street: `id`, `number` |
| GET | `/api/schools?search=&page=` | Active schools: `id`, `name`, `schoolType`, `location` |
| GET | `/api/schools/:schoolId/classes` | That school's classes: `id`, `name` |
| GET | `/api/events?search=&page=` | Events open for staff to join: `id`, `title`, `type`, `startsAt`, `venue`, `organizer` |

### Signed in (`Authorization: Bearer <accessToken>`)

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/memberships` | anyone | Register for another organisation or role (role fields only) |
| GET | `/api/memberships/organization?status=pending` | organisation admin | People who registered for my organisation |
| PATCH | `/api/memberships/organization/:id` | organisation admin | Approve, reject or suspend: `{ "status": "active" }` |
| GET | `/api/memberships/organization/change-requests` | organisation admin | Residents asking to move house, teachers asking to change class |
| PATCH | `/api/memberships/organization/:id/change-request` | organisation admin | Decide a move: `{ "decision": "approve" }` or `"reject"` |
| GET | `/api/estate-admin/streets` | estate admin | My streets and houses, with resident counts |
| POST | `/api/estate-admin/streets` | estate admin | Add a street: `{ "name": "Block B", "houses": ["House 1", "House 2"] }` |
| POST | `/api/estate-admin/streets/:streetId/houses` | estate admin | Add houses: `{ "houses": ["House 3"] }` |
| DELETE | `/api/estate-admin/houses/:houseId` | estate admin | Remove an unused house |
| DELETE | `/api/estate-admin/streets/:streetId` | estate admin | Remove an unused street |

## Estate

All of these need an estate account's token. The estate is always taken from
the token, so one estate can never read or change another's data.

### Visitor codes

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/estate/passes` | resident, estate admin | Create a visitor code |
| GET | `/api/estate/passes?status=&search=&page=` | all estate roles | List codes (`status`: `active`, `expired`, `checked_in`, `checked_out`, `revoked`) |
| GET | `/api/estate/passes/:passId` | all estate roles | One code |
| POST | `/api/estate/passes/:passId/revoke` | its resident, estate admin | Cancel an unused code |

Create body. `phone` is optional; times are ISO date-times (send them in UTC,
e.g. Dart's `toUtc().toIso8601String()`):

```json
{
  "visitorName": "Alice Smith",
  "phone": "+2348039991111",
  "purpose": "personal",
  "validFrom": "2026-10-11T08:00:00Z",
  "validTo": "2026-10-11T14:00:00Z"
}
```

- `purpose`: `personal`, `delivery`, `maintenance`, `event_guest` or `other`.
- A **resident's** code is always for their own house. The **estate admin**
  must add `"houseId": 31` to say which house the visitor is going to.
- The window must end after it starts and after now, start at most 31 days
  ahead, and last at most 7 days.
- The reply contains the 6-character `code` (also in `qrData` for the QR image).
- A resident sees the codes they created plus codes the admin issued for
  their house. Admin and security see every code in the estate.

### Gate (security officers)

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/estate/gate/lookup` | Step 1: `{ "code": "KUWGDD" }` returns the visitor and a verdict. Nothing changes yet. |
| POST | `/api/estate/gate/passes/:passId/admit` | Step 2: let the visitor in |
| POST | `/api/estate/gate/passes/:passId/deny` | Refuse entry: `{ "reason": "ID did not match" }` (optional). The code stays usable. |
| POST | `/api/estate/gate/passes/:passId/checkout` | The visitor leaves (security or admin) |

`verdict` is one of `valid`, `not_yet_valid`, `expired`, `already_used`,
`revoked`, `invalid`; `canAdmit` is true only for `valid`. Codes can be typed
in any case, with spaces or dashes. Admitting is checked again in the database
in a single step, so one code can never let two people in. Expected visitors
are `GET /api/estate/passes?status=active`; visitors inside are
`?status=checked_in`.

### Gate log, dashboard, notices

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/api/estate/logs?action=&result=&search=&page=` | all estate roles | Every entry, exit and refusal: visitor, house, who created the code, which officer handled it. A resident sees only their own. |
| GET | `/api/estate/dashboard` | all estate roles | The counters for the caller's role |
| GET | `/api/estate/notices` | all estate roles | Notices from the admin |

### Estate admin

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/estate-admin/members?role=&status=&streetId=&search=&page=` | Residents directory and security roster |
| POST | `/api/estate-admin/users` | Create a resident or security officer with a password, active at once |
| PATCH | `/api/estate-admin/security/:membershipId` | Set an officer's gate and shift: `{ "assignedGate": "Gate 1", "shift": "Morning" }` |
| POST | `/api/estate-admin/notices` | Post a notice: `{ "title": "...", "message": "..." }` |
| DELETE | `/api/estate-admin/notices/:noticeId` | Remove a notice |

Create-user body (resident; for security use `"role": "estate_security"` with
optional `assignedGate` and `shift` instead of the street and house):

```json
{
  "role": "resident",
  "fullName": "Chief Adeleke Johnson",
  "email": "chief@example.com",
  "phone": "+2348090001111",
  "password": "a starting passphrase",
  "streetId": 4,
  "houseId": 31
}
```

The password is hashed and cannot be read back by anyone. The new user's
profile has `mustChangePassword: true` until they change it, so the app can
ask for a new one at first sign-in. An email that already has a PassPoint
account is refused: that person registers for the estate themselves.

## School

All of these need a school account's token. The school is always taken from
the token, so one school can never read or change another's data.

**Who sees which students:** the admin and security see the whole school; a
teacher sees the approved students of the class they are assigned to; a
parent sees only their own children. Students do not sign in.

### Students

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/school/students` | parent, school admin | Enrol a child |
| GET | `/api/school/students?status=&classId=&search=&page=` | all school roles | Students the caller may see, each with today's status |
| GET | `/api/school/students/:id` | all school roles | One student |
| PATCH | `/api/school/students/:id` | parent, school admin | Parent: `releaseMode` only. Admin: `fullName`, `classId`, `releaseMode`. |
| GET | `/api/school/students/:id/attendance?from=&to=` | parent, teacher, admin | Attendance history (default last 30 days; dates as `2026-10-11`) |
| PATCH | `/api/school-admin/students/:id/status` | school admin | Approve, reject or withdraw: `{ "status": "active" }` |

Enrol body:

```json
{ "fullName": "David Oladimeji", "classId": 9, "releaseMode": "authorized_pickup" }
```

- `releaseMode`: `authorized_pickup` (only with a pickup pass), `self_release`
  or `school_bus`.
- A **parent's** child starts `pending` until the admin approves. The **admin**
  can add a student directly (active at once) and may add
  `"parentMembershipId"` to link a parent.
- Every student gets an 8-character `code` for their card (`qrData`).

### Attendance

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/school/attendance` | teacher, school admin | Mark today: `{ "records": [{ "studentId": 4, "status": "present" }] }` |
| GET | `/api/school/attendance?classId=&date=` | teacher, school admin | A class list with each student's status for the day |

`status` is `present`, `late` or `absent`. A teacher can only mark their own
class; if any student in the list is not theirs, nothing is saved. Marking
again corrects the day.

### Pickup passes

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/school/pickup-passes` | parent | Authorise someone to collect their own child |
| GET | `/api/school/pickup-passes?status=&studentId=&page=` | parent, admin, security | List (`status`: `active`, `expired`, `used`, `revoked`) |
| POST | `/api/school/pickup-passes/:id/revoke` | its parent, school admin | Cancel an unused pass |

```json
{
  "studentId": 4,
  "collectorName": "Uncle John Doe",
  "collectorPhone": "+2348039991111",
  "relationship": "uncle",
  "notes": "He will come in a blue Camry.",
  "validFrom": "2026-10-11T13:30:00Z",
  "validTo": "2026-10-11T15:30:00Z"
}
```

`relationship`: `uncle`, `aunt`, `driver`, `grandparent`, `sibling` or
`other`. `notes` is optional. The child must be approved first. The same
time-window limits as visitor codes apply.

### School gate (security officers)

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/school/gate/lookup` | Step 1: `{ "code": "..." }`, a student card or a pickup pass. Nothing changes yet. |
| POST | `/api/school/gate/students/:id/check-in` | The student arrives (once per day) |
| POST | `/api/school/gate/students/:id/release` | The student leaves. Send `{ "pickupPassId": 7 }` for a pickup; send nothing for self release or school bus. |
| POST | `/api/school/gate/pickup-passes/:id/deny` | Turn the collector away: `{ "reason": "No ID" }` (optional). The pass stays usable. |

The lookup reply has `kind` (`student`, `pickup_pass` or `unknown`),
`verdict`, `canCheckIn`, `canRelease`, the `student` and the `pickupPass`.
Verdicts: `valid`, `invalid`, `not_yet_valid`, `expired`, `already_used`,
`revoked`, `student_not_active`, `student_absent`, `already_released`,
`pickup_pass_required`. Using the pass and recording the departure happen
together, so a pass can never release a child twice, and a child can never be
released twice in one day.

### Gate log, dashboard, alerts

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/api/school/logs?action=&result=&date=&search=&page=` | all school roles | Arrivals, releases and refusals with the officer and the collector. Parents and teachers see only their own students. |
| GET | `/api/school/dashboard` | all school roles | The counters for the caller's role |
| POST | `/api/school/notices` | school admin, teacher | Send an alert: `{ "category": "school_bus_delay", "message": "..." }` |
| GET | `/api/school/notices?category=&page=` | all school roles | Read alerts |
| DELETE | `/api/school/notices/:id` | school admin, or the teacher who posted it | Remove an alert |

`category`: `safety_alert`, `school_bus_delay`, `weather_warning` or
`general_info`. `title` is optional and defaults to the category's name.

### School admin

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/school-admin/classes` | Classes with teachers, student count and today's attendance |
| POST | `/api/school-admin/classes` | Add classes: `{ "classes": ["Primary 1", "Primary 2"] }` |
| PATCH | `/api/school-admin/classes/:id` | Rename: `{ "name": "Primary 1A" }` |
| DELETE | `/api/school-admin/classes/:id` | Remove a class with no teachers or students |
| GET | `/api/school-admin/members?role=&status=&classId=&search=&page=` | Teachers, parents and security |
| POST | `/api/school-admin/users` | Create a teacher, parent or security officer with a password |
| PATCH | `/api/school-admin/teachers/:membershipId` | Assign a teacher to a class: `{ "classId": 9 }` |
| PATCH | `/api/school-admin/security/:membershipId` | Set an officer's gate and shift |

Create-user body: `role` is `teacher` (needs `classId`), `parent`, or
`school_security` (optional `assignedGate`, `shift`), plus `fullName`, `email`,
optional `phone`, and `password`. It follows the same rules as the estate's
create-user.

### School face biometrics

Face identification is an optional second way to identify a student or pickup
collector at the gate. Codes and QR cards keep working, and a face match never
performs a gate action by itself.

- The phone computes a 128-number template (OpenCV YuNet + SFace, `sface_v1`)
  and sends only the numbers. The server stores them encrypted (AES-256-GCM,
  key in `BIOMETRIC_ENCRYPTION_KEY`) and compares only within the same school.
- A match returns short-lived (60 s), single-use `faceAuthorizations` bound to
  one officer and one action (`checkIn`, `release` or `deny`). The officer still
  confirms the action, and the same gate rules apply. Every check-in, release
  and refusal records `method: "face"` in the gate log; failed and ambiguous
  face checks are logged as denied (`face_no_match`, `face_multiple_matches`).
- The consent notice lives in
  [src/modules/schools/biometric.notice.ts](src/modules/schools/biometric.notice.ts).
  Its current version is `2026-12-29` (status `approved`). Enrolment needs a
  `granted` parent consent whose `consentVersion` equals the current notice
  version, and consent cannot be recorded while the notice is a draft. When the
  wording changes: bump the version and set status to `draft` until approved.
- `BIOMETRIC_ENABLED` (default `false`) and `BIOMETRIC_ENCRYPTION_KEY` (32
  random bytes, base64) switch the server on. While either is missing, every
  face route answers `503 BIOMETRICS_UNAVAILABLE`. Never change the key after
  templates exist: they would no longer decrypt and matching would find nothing.

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/api/school/gate/settings` | all school roles | `codeEnabled`, `faceEnabled`, `defaultMethod`, `faceThreshold`, `faceMargin`, `faceOperational`, `noticeStatus`, `noticeVersion` |
| PATCH | `/api/school-admin/gate-settings` | school admin | Change the gate settings; face cannot be enabled until the notice is approved and the server is configured |
| PATCH | `/api/school-admin/members/:membershipId/biometric-permission` | school admin | `{ "canEnrolBiometrics": true }` for a teacher or security officer |
| GET | `/api/school/biometrics/notice` | school roles | The approved notice |
| GET | `/api/school/students/:studentId/biometric-consent` | parent, staff | Notice, latest consent decision and whether a template is active |
| POST | `/api/school/students/:studentId/biometric-consent` | the child's parent | `{ "decision": "granted" \| "declined" \| "withdrawn" }` |
| POST | `/api/school/students/:studentId/biometrics/face` | school admin, or a teacher/security officer with the permission | `{ "embedding": [128 numbers] }`; replaces any earlier template |
| DELETE | `/api/school/students/:studentId/biometrics/face` | same | Deactivate the student's template |
| POST | `/api/school/pickup-passes/:passId/collector-face` | same | `{ "embedding": [...], "collectorConfirmed": true }`; staff-operated, in person |
| POST | `/api/school/gate/identify-face` | school security | `{ "embedding": [...] }` → match plus `faceAuthorizations` |

`codeEnabled: false` makes `/api/school/gate/lookup` and every code-based
check-in, release and deny answer `403 CODE_GATE_DISABLED`; face keeps working.
`faceEnabled` gates the face routes. `defaultMethod` is stored for the app as a
preferred method and does not block either route. A student's templates are
deactivated when consent is withdrawn or the student is withdrawn; a collector's
template dies with its pickup pass (used, revoked or expired).

## Event

All of these need an event account's token. The organiser is always taken
from the token, so one organiser can never read or change another's events.

**Who reaches which event:** the organiser reaches every event of theirs. A
security officer reaches only the one event they are assigned to.

### Events (organiser)

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/event/events` | organiser | Create an event |
| GET | `/api/event/events?status=&search=&page=` | organiser, security | The organiser's events, or the officer's one event, each with head counts |
| GET | `/api/event/events/:eventId` | organiser, security | One event with head counts |
| PATCH | `/api/event/events/:eventId` | organiser | Edit, or set `"status"` to `cancelled` or `completed` |

```json
{
  "title": "Ola & Chioma Wedding Gala",
  "type": "wedding",
  "startsAt": "2026-12-18T17:00:00Z",
  "venue": "Eko Hotels Grand Ballroom",
  "capacity": 350
}
```

`type`: `wedding`, `conference`, `concert`, `private_party`,
`corporate_gala` or `other`. `startsAt` must be in the future. `capacity`
counts people, and cannot be lowered below the number already invited.

### Invitations (the guest list)

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/event/events/:eventId/invitations` | organiser | Invite a guest |
| GET | `/api/event/events/:eventId/invitations?status=&category=&search=&page=` | organiser, security | The guest list (`status`: `invited`, `checked_in`, `cancelled`) |
| GET | `/api/event/invitations/:id` | organiser, security | One invitation |
| PATCH | `/api/event/invitations/:id` | organiser | Edit (send `null` to clear phone, email, table or notes) |
| POST | `/api/event/invitations/:id/cancel` | organiser | Withdraw an unused invitation |

```json
{
  "guestName": "Dr. Adeleke Balogun",
  "phone": "+2348031234567",
  "email": "adeleke@example.com",
  "guestsAllowed": 1,
  "tableAssignment": "VIP Table 4",
  "category": "vip",
  "notes": "Vegetarian"
}
```

Only `guestName` is required. `guestsAllowed` is how many extra people the
guest may bring (default 0). `category`: `regular`, `vip`, `vvip`, `vendor`
or `staff`. Each invitation takes `1 + guestsAllowed` places; when the event
is full, new invitations are refused. The reply has the 6-character `code`
(also in `qrData`).

### The door

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/event/gate/lookup` | security, organiser | Step 1: `{ "code": "..." }`. The organiser adds `"eventId"`. Nothing changes yet. |
| POST | `/api/event/gate/invitations/:id/check-in` | security, organiser | Step 2: let the guest in |
| POST | `/api/event/gate/invitations/:id/deny` | security, organiser | Refuse entry: `{ "reason": "..." }` (optional). The invitation stays usable. |
| POST | `/api/event/gate/invitations/:id/undo` | organiser | Reverse a check-in made by mistake |

`verdict`: `valid`, `already_checked_in`, `cancelled`, `event_not_active`,
`wrong_event` (a real invitation, but for another event of the same
organiser) or `invalid`. A security officer's event is always the one they
are assigned to, whatever the request says. An invitation can be checked in
only once, even if two officers scan it at the same moment.

### Door log, dashboard

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/api/event/events/:eventId/logs?result=&search=&page=` | organiser, security | Check-ins, refusals and corrections with who handled each |
| GET | `/api/event/dashboard?eventId=` | organiser, security | Organiser: totals plus one event in focus (the next one if none is named). Security: their event, their gate and their own check-ins. |

Head counts (`stats`) on every event: `capacity`, `invitations`,
`invitedPeople`, `checkedInInvitations`, `checkedInPeople`,
`expectedInvitations`, `expectedPeople`, `spacesLeft`, `cancelledInvitations`.

### The organiser's security team

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/event-organizer/members?eventId=&status=&search=&page=` | The team: each officer's event, gate and check-in count |
| POST | `/api/event-organizer/users` | Create a security officer with a password for one event |
| PATCH | `/api/event-organizer/security/:membershipId` | Move an officer to another event, or set their gate: `{ "eventId": 4, "assignedGate": "Gate B" }` |

Create-user body: `fullName`, `email`, optional `phone`, `password`,
`eventId`, optional `assignedGate`. Security who register themselves are
approved through `PATCH /api/memberships/organization/:id`, like every other
member.

## Super admin

Every route here needs a super admin's token, and re-checks in the database
that the caller still is one. Super admins sign in like anyone else; they are
created with `npm run seed`, never through sign-up.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/admin/dashboard` | Totals: users, organisations by type and status, pending work, today's activity |
| GET | `/api/admin/organizations?status=&type=&search=&page=` | Every organisation |
| GET | `/api/admin/organizations/:id` | One organisation, its members and a count per role |
| PATCH | `/api/admin/organizations/:id/status` | Activate, suspend or reject: `{ "status": "active" }` |
| GET | `/api/admin/users?role=&status=&organizationId=&search=&page=` | Every user with their accounts |
| GET | `/api/admin/users/:id` | One user |
| PATCH | `/api/admin/users/:id/status` | Suspend or reactivate everywhere: `{ "status": "suspended" }` |
| POST | `/api/admin/users/:id/reset-password` | Set a temporary password: `{ "newPassword": "..." }` |
| GET | `/api/admin/audit-logs?action=&userId=&from=&to=&search=&page=` | Sign-ins, lockouts, approvals and changes |
| GET | `/api/admin/audit-logs/export` | The same, as a CSV file (newest 5000 rows) |
| GET | `/api/admin/gate-logs?organizationId=&result=&page=` | Gate activity across every estate |
| GET | `/api/admin/settings` | Platform rules and the range each may take |
| PATCH | `/api/admin/settings` | Change rules: `{ "passMaxWindowDays": 3 }` |

- **Suspending a user** signs them out of every device and blocks sign-in
  until they are reactivated.
- **Resetting a password** replaces it; nobody can read the old one. The user
  is signed out everywhere, any lockout is cleared, and `mustChangePassword`
  is set so the app asks them for a new one.
- **Super admin accounts cannot be suspended or reset through the API.**
- `action` on the audit log accepts an exact name (`login.failed`) or a prefix
  ending in a dot (`login.`).
- Settings: `passMaxWindowDays` (1 to 30, default 7) is the longest a visitor
  code may stay valid; `passMaxDaysAhead` (1 to 90, default 31) is how far
  ahead one may be booked.

## Sign-up bodies

Every sign-up sends these:

| Field | Required | Notes |
|---|---|---|
| `fullName` | yes | For security roles this is the officer's name |
| `email` | yes | |
| `phone` | no | |
| `password` | yes | At least 8 characters, not a common password |
| `organizationType` | yes | `estate`, `school` or `event` |
| `role` | yes | Must belong to that type |

Plus exactly the fields for the chosen role. Any other field is rejected.

| `organizationType` | `role` | Extra fields |
|---|---|---|
| `estate` | `estate_admin` | `estateName`, `address`, `city` (city or state), `totalHouses` (number) |
| `estate` | `resident` | `estateId`, `streetId`, `houseId` |
| `estate` | `estate_security` | `estateId` |
| `school` | `school_admin` | `schoolName`, `schoolType` (`nursery`, `primary`, `secondary`, `other`), `location` |
| `school` | `teacher` | `schoolId`, `classId` |
| `school` | `parent` | `schoolId` |
| `school` | `school_security` | `schoolId` |
| `event` | `event_organizer` | `organizerName`, `description` |
| `event` | `event_security` | `eventId` (an event from `GET /api/events`, not the organiser) |

The ids are the ones returned by the list routes above. The API checks that
the estate, school or event exists and is active, that the street belongs to
the estate and the house to the street, and that the class belongs to the
school. If anything does not match, nothing is saved.

Estate admin:

```json
{
  "fullName": "Sarah Jenkins",
  "email": "sarah@example.com",
  "phone": "+2348031234567",
  "password": "a long passphrase",
  "organizationType": "estate",
  "role": "estate_admin",
  "estateName": "Emerald Court Estate",
  "address": "1 Admiralty Way",
  "city": "Lagos",
  "totalHouses": 120
}
```

Estate resident:

```json
{
  "fullName": "Ola Oladimeji",
  "email": "ola@example.com",
  "password": "a long passphrase",
  "organizationType": "estate",
  "role": "resident",
  "estateId": 57,
  "streetId": 4,
  "houseId": 31
}
```

School admin:

```json
{
  "fullName": "Stella Adams",
  "email": "stella@example.com",
  "password": "a long passphrase",
  "organizationType": "school",
  "role": "school_admin",
  "schoolName": "Excellent Glory School",
  "schoolType": "primary",
  "location": "12 Unity Road, Ikeja"
}
```

Teacher:

```json
{
  "fullName": "Michael Johnson",
  "email": "michael@example.com",
  "password": "a long passphrase",
  "organizationType": "school",
  "role": "teacher",
  "schoolId": 140,
  "classId": 9
}
```

Event organizer:

```json
{
  "fullName": "David Vance",
  "email": "david@example.com",
  "password": "a long passphrase",
  "organizationType": "event",
  "role": "event_organizer",
  "organizerName": "Lagos Tech Summit",
  "description": "Annual technology conference at Eko Hotels."
}
```

Security (estate shown; school uses `schoolId`, event uses `eventId`):

```json
{
  "fullName": "Officer Mike Johnson",
  "email": "mike@example.com",
  "password": "a long passphrase",
  "organizationType": "estate",
  "role": "estate_security",
  "estateId": 57
}
```

If the email already has an account, the password must be that account's
password and the registration is added to it.

## Editing the profile

`PATCH /api/profile` changes the account the user is signed in to. Send only
the fields you want to change. Everyone may send `fullName` and `phone`
(`"phone": null` removes it). The rest depends on the role:

| Role | Extra fields | Effect |
|---|---|---|
| `estate_admin` | `estateName`, `address`, `city`, `totalHouses` | Changes the estate at once |
| `school_admin` | `schoolName`, `schoolType`, `location` | Changes the school at once |
| `event_organizer` | `organizerName`, `description` | Changes the event at once |
| `resident` | `streetId` + `houseId` (both, in their own estate) | Sent to the estate admin for approval |
| `teacher` | `classId` (in their own school) | Sent to the school admin for approval |
| security roles, parent | none | |

A field that belongs to another role is rejected. Nobody can change which
estate, school or event they belong to here; that is a new registration.

While a move is waiting, the member keeps their current house or class and the
profile shows the request under `activeMembership.pendingChange`. The admin
sees it at `GET /api/memberships/organization/change-requests` and decides it
with `PATCH /api/memberships/organization/:id/change-request`.

Email and password are changed through their own routes, which ask for the
current password.

## Email codes

PassPoint emails 6-digit codes; the user types them into the app.

- **Sign-up:** a new user gets a code. Until they enter it
  (`POST /api/auth/verify-email`) they cannot be approved, their organisation
  cannot be activated, and they cannot enter an account. The sign-up reply has
  `emailVerificationRequired: true` and `user.emailVerified: false`.
- **Forgot password:** `forgot-password` always gives the same answer, whether
  or not the email has an account. `reset-password` sets the new password,
  signs the user out everywhere and clears any lockout.
- **Change email:** the code goes to the *new* address. Nothing changes until
  it is confirmed; the old address then gets a notice.
- **Rules:** a code lasts 15 minutes, dies after 5 wrong guesses, works once,
  can be re-sent after 60 seconds, and at most 5 are sent per hour. Only a
  keyed hash of each code is stored.
- Users an admin creates count as confirmed. Accounts that existed before
  this feature were marked confirmed.

### Sending real email

With `MAIL_MODE=console` (the default for development) nothing is sent: each
email is printed in the terminal running the server, code included. For real
sending, put your provider's SMTP details in `.env`:

```
MAIL_MODE=smtp
MAIL_FROM=PassPoint <no-reply@yourdomain.com>
SMTP_HOST=smtp.resend.com
SMTP_PORT=587
SMTP_USER=resend
SMTP_PASS=<your API key>
```

Any SMTP provider works (Resend, Brevo, Postmark, Amazon SES).

**EmailJS** is also supported: set `MAIL_MODE=emailjs` and the four
`EMAILJS_` values. In the EmailJS dashboard:

1. Account → Security: turn on "Allow EmailJS API for non-browser
   applications". Without it every send is refused with a 403.
2. Email Templates → your template: To Email `{{to_email}}`, Subject
   `{{subject}}`, and in the Content's code view put only `{{{message_html}}}`
   (three braces, so the designed email is shown instead of its code).

`npm run mail:test -- you@example.com` sends one sample and writes the design
to `mail-preview.html`. If EmailJS refuses a send during development, the
email is also printed in the terminal so testing is not blocked.

Production refuses to start in console mode. To switch the sign-up code off while no
provider is set up, use `REQUIRE_EMAIL_VERIFICATION=false`.

## QR codes

Every pass, student card, pickup pass and invitation has two values:

- `code`: the short code a person can read out or type.
- `qrData`: what to draw as the QR image. It is the code plus a signature
  only this server can make, e.g. `PP1.v.57.KUWGDD.<signature>`.

The gate `lookup` routes accept either in their `code` field. A scanned
QR must have a valid signature, belong to that organisation and be the right
kind for that gate; otherwise it is refused as not genuine and the attempt is
logged. `QR_SIGNING_SECRET` in `.env` signs them: changing it makes
every QR already issued stop scanning (typed codes keep working).

## Photos

Profile pictures and student photos are uploaded as `multipart/form-data` with
one file in a field named `photo` (JPG, PNG or WebP, up to 4 MB).

| Method | Path | Who |
|---|---|---|
| POST / DELETE | `/api/profile/photo` | the user themselves |
| GET | `/api/users/:userId/photo` | the user, members of an organisation they share, the super admin |
| POST / DELETE | `/api/school/students/:id/photo` | the child's parent, the school admin |
| GET | `/api/school/students/:id/photo` | anyone at the school allowed to see that student |

The picture is decoded and re-saved as WebP (longest side 800 px), which
rejects files that only pretend to be pictures and removes hidden data such
as the GPS location. Pictures get random names and are never public: the app
loads `photoUrl` with its token, like any other request. They are kept in the
database (the `photos` table), because the host has no disk of its own. A
picture is about 50 to 100 KB, so thousands fit; if they ever outgrow the
database, only `src/lib/uploads.ts` has to change to store them elsewhere.

## Notifications

Each notification is saved to the person's in-app list and pushed to their
phones through Firebase Cloud Messaging. The list is the record: it is still
there if a push was missed or switched off.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/notifications/devices` | Register this phone: `{ "token": "<FCM token>", "platform": "android" }` (or `ios`). Call after sign-in and whenever Firebase issues a new token. |
| DELETE | `/api/notifications/devices` | `{ "token": "..." }`. Call at sign-out so this phone stops receiving pushes. |
| GET | `/api/notifications?unread=true&page=` | The list, newest first, with `unreadCount` |
| GET | `/api/notifications/unread-count` | For the badge on the bell |
| POST | `/api/notifications/:id/read` | Mark one as read |
| POST | `/api/notifications/read-all` | Mark all as read |

Each item has `type`, `title`, `body`, `organization`, `read`, `createdAt` and
`data` (ids for opening the right screen, e.g. `{ "passId": 12 }`). A push
carries the same `type` and `data`, with every value as text.

| `type` | Who is told | When |
|---|---|---|
| `visitor.arrived`, `visitor.left`, `visitor.refused` | The resident who issued the code (or everyone in the house, for an admin's code) | At the estate gate |
| `student.arrived`, `student.released`, `pickup.refused` | The child's parent | At the school gate |
| `student.pending` | School admins | A parent enrols a child |
| `student.approved`, `student.rejected`, `student.withdrawn` | The parent | The admin decides |
| `membership.pending` | The organisation's admins | Someone registers (after confirming their email) |
| `membership.approved`, `.rejected`, `.suspended` | The member | The admin decides |
| `change_request.pending` / `.approved` / `.rejected` | Admins / the member | A house or class change |
| `organization.pending` | Super admins | A new organisation registers |
| `organization.activated`, `.suspended`, `.rejected` | The organisation's admin | The super admin decides |
| `notice.posted`, `alert.<category>` | Every active member except the sender | An estate notice or school alert |
| `event.assigned` | The security officer | The organiser assigns them to an event |

Pushes need `firebase-service-account.json` in this folder (Firebase console →
Project settings → Service accounts → Generate new private key). It is a
secret and is excluded from git. Without it the in-app list still works and
nothing is pushed. `npm run push:test` checks the key without sending
anything. A phone belongs to whoever is signed in on it now, at most ten
phones are kept per person, and addresses Firebase reports as dead are
removed automatically.

## Sign-in flow

1. `POST /api/auth/login` returns `user`, `memberships`, `activeMembership`,
   `accessToken`, `refreshToken`.
2. If there is exactly one usable membership, `activeMembership` is already
   set: open the dashboard for `activeMembership.role`.
3. Otherwise show the list of `memberships`. When the user picks one, call
   `POST /api/auth/select-membership` and use the tokens it returns.
4. Entries with `canEnter: false` are waiting for approval.
5. The access token lasts 15 minutes. When a request returns `401`, call
   `POST /api/auth/refresh` with the stored refresh token and retry. **Each
   refresh token works once; always store the new one.**

Each membership carries its organisation (with the fields for its type), and
for residents the `house` and street, for teachers the `class`.

## Security measures

- Passwords hashed with **Argon2id** (OWASP parameters) plus a server-side
  pepper. Nobody, including the super admin, can read a password.
- Common and too-short passwords are refused.
- Sign-in failures always return the same message, and take the same time,
  whether or not the account exists.
- An email or phone is **locked** after repeated failures (15 min, doubling).
  Failures are counted per address, so a stranger guessing a password locks
  out only themselves; four times as many failures from all addresses
  together lock the account for everyone.
- Per-address **rate limits** on sign-in, sign-up, refresh and the lists,
  counted in the database so every copy of the API shares the same count.
- **Short-lived access tokens** (15 min), signed with a pinned algorithm, and
  checked against their session on every request: signing out, a password
  change or a suspension stops them at once (`401 INVALID_ACCESS_TOKEN`).
- An account created by an admin, or whose password an admin reset, can do
  nothing but read its profile and **choose its own password** first. Every
  other route answers `403 PASSWORD_CHANGE_REQUIRED` until it has.
- Search boxes treat `%` and `_` as ordinary characters.
- The demo testers (`npm run seed:demo`) get a new random password on every
  run, printed once; no password is written in the code.
- **Refresh tokens** are random, stored only as hashes, single use, and the
  whole session is revoked if a used one is presented again.
- Changing the password or sign-in email needs the **current password** again,
  and signs every other device out.
- New users must **confirm their email** with a 6-digit code; forgot-password
  and email changes use the same short-lived, single-use codes.
- **QR codes are signed**, so a forged or edited QR is refused at the gate.
- **Face templates are encrypted** (AES-256-GCM), decryption failures are ignored
  rather than matched, and a face match only yields a one-time, action-bound
  proof — never a gate action directly.
- **Uploads are re-encoded**: only real pictures are kept, hidden data is
  stripped, and photos are served only to people allowed to see them.
- **Object-level checks**: every id a client sends (estate, street, house,
  school, class, membership) is looked up together with its owner, so an id
  from another organisation never matches.
- Visitor codes are random, single use, bound to a time window judged by the
  server's clock, and admitted in one atomic database step.
- Every gate decision is written to `gate_logs`, including refusals and
  unknown codes, and cannot be edited.
- **Role checks** on every admin route, re-read from the database so a
  suspension takes effect immediately.
- The organisation comes from the verified token, never from the request.
- Strict input validation per role; unknown fields are rejected.
- Public lists return only names and ids, never members or contacts, and are
  paged and rate limited.
- Security headers (helmet), small body limit, no stack traces in responses,
  secrets and tokens redacted from logs.
- An `audit_logs` table records sign-ins, lockouts, token reuse and approvals.

## Going live (Vercel + Neon)

The code is pushed to GitHub and Vercel deploys it on every push. Vercel runs
the app exported from `src/app.ts`; its build step (`npm run vercel-build`)
creates or updates the tables in the Neon database.

Settings to add in Vercel (Project, Settings, Environment Variables). None of
them come from the `.env` on your computer automatically:

| Setting | Value |
|---|---|
| `DATABASE_URL` | Neon connection string, the **pooled** one (its host contains `-pooler`) |
| `DIRECT_URL` | Neon connection string, the **direct** one (used only to create tables) |
| `JWT_ACCESS_SECRET`, `PASSWORD_PEPPER`, `QR_SIGNING_SECRET` | New long random values. Never change the pepper or the QR secret afterwards: passwords and printed QR codes depend on them. |
| `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD` and the other super admin values | As in `.env.example` |
| `MAIL_MODE` and the `EMAILJS_*` values | As in your `.env` |
| `REQUIRE_EMAIL_VERIFICATION` | `true` |
| `FIREBASE_SERVICE_ACCOUNT` | The whole content of `firebase-service-account.json` |
| `TRUST_PROXY` | `1` (so each phone is counted by its own address) |
| `APP_TIMEZONE` | `Africa/Lagos` (already the default). Decides what "today" is for attendance and dashboard numbers; the host's own clock is GMT. |
| `BIOMETRIC_ENABLED` | `true` to allow school face identification; `false` keeps every face route off. |
| `BIOMETRIC_ENCRYPTION_KEY` | 32 random bytes, base64 (see `.env.example`). Encrypts face templates; never change it after enrolment. |

After the first deploy, create the super admin once, from your computer, with
`DATABASE_URL` pointing at Neon: `npm run seed`.

Things to know:

- Vercel's free plan is for non-commercial use; a product with paying
  customers needs the Pro plan.
- The API is frozen as soon as it replies. Work that finishes later (audit
  log, push, email) goes through `inBackground` in `src/lib/background.ts`.
- Nothing may be kept in memory or on disk between requests. Photos and
  request counters are in the database for that reason.
- A request cannot be larger than 4.5 MB.
- The API must run in the same region as the database, or every database
  question crosses an ocean. `vercel.json` sets the region: `fra1`, to match
  the Neon project in Europe (Frankfurt). If the database ever moves, change
  the region with it.
- From a computer in Nigeria the Neon database is slow (about a quarter of a
  second per question). For everyday work, `npm run db:local` with the local
  address in `.env` is much faster.
- If `npm run db:deploy` says `P1001`, the database was asleep. Run it again.
- Neon pauses an unused database and wakes it on the next request, which adds
  about a second to that one request.
