# LendFlow — Lending Management System (Prototype V1)

A lending operations platform for Philippine lenders: borrowers → loan creation with server-side
calculations → configurable agreement templates → server-generated PDF agreements → mobile
e-signing with signatures permanently embedded in the PDF → approval → release → collections,
receipts, an immutable ledger, reports and audit logs.

**Stack:** React 19 + TypeScript + Vite + Tailwind v4 + shadcn/ui · TanStack Query · React Hook Form + Zod ·
Recharts · Supabase (Postgres, Auth, Storage, Edge Functions) · pdf-lib (server) · pdf.js (viewer) · signature_pad.

---

## 1. Run locally

```bash
npm install
cp .env.example .env      # set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (public values only)
npm run dev               # http://localhost:5173
```

Other scripts: `npm run build`, `npm run typecheck`, `npm run test:db` (database tests in PGlite), `npm run db:bundle`.

## 2. Deploy the backend to Supabase

The backend is everything under `supabase/`. You need the Supabase CLI logged into the account that owns the project.

```bash
npx supabase login
npx supabase link --project-ref <your-project-ref>      # asks for the database password
npx supabase db push                                    # applies supabase/migrations/*.sql
npx supabase functions deploy                           # deploys all 5 Edge Functions
```

No function secrets need to be set: `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are
injected automatically. Never put the service-role key in `.env`.

**Without the CLI (database only):** paste `supabase/deploy/lendflow_all_migrations.sql` into the SQL Editor and run it
once. Edge Functions still require the CLI.

**Auth settings (Dashboard → Authentication):**
- *Sign In / Providers → Allow new users to sign up*: **off**. Lender accounts are created only by the platform admin;
  logins are created server-side with the admin API, which works with sign-ups disabled.
- *URL Configuration*: set *Site URL* to your app URL and add it to the redirect URLs (needed for password reset emails).

**First run:**
1. Create the platform super admin: `npm run seed:admin -- you@example.com` (needs the CLI login/link above). The
   password is typed at a hidden prompt and is never written to a file.
2. Sign in → the admin console (`/admin`) → **Create account** for each lending business (business details + owner
   email and temporary password). This seeds its loan products, agreement template and role permissions.
3. The owner signs in, sets their own password, optionally loads sample data in *Settings → Sample data*, and adds
   staff in *Users & Staff*.

### Platform administration
The super admin creates, edits, suspends and reactivates lender accounts, adds logins and resets passwords. They are
not members of any account, so RLS gives them no access to borrower, loan, payment or document records — the console
shows only per-account counts and totals. Suspending an account blocks all of its users (no records are changed).
Self-service sign-up and onboarding are disabled (`create_organization` refuses), so a stray login gets no access.

## 2b. Deploy the web app (Vercel)

Import the GitHub repository in Vercel (framework preset **Vite**; `vercel.json` sets the build and the SPA rewrite so
links such as `/sign/<token>` and `/admin` open directly). Then:

1. *Project → Settings → Environment Variables*: add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (the same public
   values as `.env`) for Production and Preview. Vite bakes them in at build time, so **redeploy** after adding them.
2. Supabase *Authentication → URL Configuration*: set *Site URL* to the Vercel URL and add `https://<your-app>.vercel.app/**`
   (and `http://localhost:5173/**` for local work) to the redirect URLs, so password-reset links return to the app.

Never add the service-role key to Vercel: the browser only needs the anon key; privileged work runs in Edge Functions.

## 3. Architecture

```
src/
  services/          API layer (pure async functions; no React) — reusable by any client
  features/<module>/ pages and dialogs per module
  components/        shadcn/ui + shared components (DataTable, PdfViewer, SignaturePad, …)
  lib/               formatting (₱, Asia/Manila), constants (PH IDs, regions), errors, export
supabase/
  migrations/        schema, RLS, financial engine and workflow RPCs (the business rules live here)
  functions/         Edge Functions (Deno): PDFs, signing, receipts, staff admin
    _shared/         template engine + formatters shared with the web app, PDF layout engine
tests/db/            PGlite-based tests that run every migration and the acceptance scenarios
```

Business logic is **not** in React components:

| Concern | Where |
|---|---|
| Loan calculation (flat / diminishing, frequencies, day count, rounding, EIR) | `compute_loan_schedule()` (PL/pgSQL, `numeric` = decimal-safe) |
| Loan lifecycle (create, submit, approve, reject, cancel, release, default, close, reschedule) | `*_loan` RPCs with row locks |
| Payments, allocation, penalties, settlement, reversal, adjustments | `record_payment`, `reverse_payment`, `apply_loan_adjustment`, `get_settlement_quote` |
| Ledger & balances | `lf_post_ledger()` — the only place outstanding balances change |
| Agreement generation & signing state | `agreement_begin` / `agreement_complete` / `signature_commit` / `agreement_set_pdf` |
| PDF rendering, signature embedding, SHA-256 | Edge Functions `agreement-generate`, `agreement-sign`, `public-signing` |
| Receipts PDF | Edge Function `receipt-pdf` (from a frozen receipt snapshot) |
| Permissions & org isolation | `has_permission()`, `can_access_loan/borrower()`, RLS on every table, storage policies |

### Key rules implemented
- **Rates:** entered rate = nominal rate per chosen period; periodic rate = rate × ppy(rate period) ÷ ppy(frequency)
  (monthly 12, weekly 52, daily 360 on 30/360 or 365 on actual). Conversions are shown in the preview disclosures.
  Diminishing loans can accrue on actual days (actual/365, actual/actual — leap years, irregular first period).
  Final installment absorbs rounding. Effective interest rate (IRR) is disclosed.
- **Separate balances:** principal, interest, charges, penalties, total. Allocation order is configurable
  (default penalty → charges → interest → principal), installment by installment.
- **Early settlement** charges interest earned to date only (prorated / full current period / due-only, configurable);
  unearned interest is rebated and ledgered.
- **No deletes** on financial or document records (triggers). Corrections are reversals (latest payment first) or
  adjustments, each with a ledger entry. Posted payments, receipts, snapshots, signatures and signed agreements are immutable.
- **Duplicate protection:** idempotency key per payment dialog + loan row lock + unique bank/e-wallet references.
- **Signing:** time-limited single-use links (hashed tokens), identity check (date of birth or ID last 4), rate limits,
  lockout after 5 failures, consent record, IP/device capture. Each signature is committed in a DB transaction, then the
  signed PDF is rebuilt deterministically from the frozen unsigned PDF + all committed signatures and stored with its
  SHA-256 (compare-and-set). Retries are idempotent; a committed signature survives closing the browser or losing the
  connection, and a "Rebuild signed PDF" action recovers an interrupted finalization. The final PDF includes an
  Electronic Signature Certificate page.
- **Personal Loan Agreement Form:** the default template of every account (template setting `layout: personal_form`).
  Page 1 is the one-page form, drawn by `_shared/pdf/personalForm.ts` at the positions of the original document with the
  borrower, lender, date, place, amount, final repayment date, a one-line schedule summary and the collateral written on its
  lines; the borrower, lender and co-maker signatures are embedded on the form's own signature lines. The template body
  (loan details, repayment schedule, late payment terms) prints on the pages after it. `loans.collateral` and
  `loans.loan_place` are saved by `set_loan_agreement_details` (or through `agreement-generate`) until someone signs.
- **Making a loan (Simplified Lending):** four steps in both apps: Borrower → Loan details → Agreement & signature → Release.
  *Continue to agreement* saves the draft and generates the PDF; the first signature (or sending a signing link) calls
  `confirm_simplified_loan`, so there is no separate review or confirmation; the last signature opens the release.
  A borrower without open loans skips the loan-accounts screen.
- **Making a loan (Complete Lending):** Borrower → Loan details → Agreement. The live calculation beside the loan details
  carries the payment schedule and the rate disclosure (there is no separate preview step).
- **Waiting time:** `agreement-sign` answers once a signature is committed and rebuilds the PDF after the response
  (`afterResponse`, retried; the next signature also repairs it). Only the last signature waits for the sealed PDF. The apps
  wake the Edge Functions when the loan form opens (empty OPTIONS request) and shrink photos over 500 KB to 2000 px before upload.
- **Renewal settlement balance:** `lf_settlement_quote(loan, date, p_renewal => true)`. Flat loans settle all unpaid contract
  interest (it is fixed for the whole loan); diminishing loans settle interest due or earned per the early-settlement rule. Principal,
  charges and penalties are always included. `lf_check_renewal_covers` refuses a shortfall when the renewal is saved, confirmed and
  released. The settlement is posted at release with method `renewal` and ledger type `renewal_settlement`, and the collection totals
  and cash reports leave it out. A loan paid off early in cash still follows the early-settlement rule.
- **Payment shorter than the cutoff:** when the ATM withdrawal is less than what is due, the apps deduct all of it (oldest due
  date first across the ticked loans, `shortfall.ts` / `Shortfall.kt`). The rest stays on its installment, and the penalty
  engine charges it per the loan's late-payment terms after the grace days (`lf_penalty_increment`, on the unpaid amount only).
- **Collections:** a borrower with several loans pays them at the same time. `get_collection_quote` lists every payable loan
  with what is due; `record_collection` posts one payment per chosen loan in one transaction through the same payment engine
  and keeps what belongs to the whole collection (`payment_collections`: ATM withdrawal, total deducted, cash returned, one
  receipt snapshot that lists each loan). All or nothing; idempotent; reversing one payment leaves the others posted.
- **Receipts:** every thermal receipt is a `Slip` (`src/features/payments/receipt/model.ts`, mirrored in the Android
  `ReceiptModel.kt`): title, business, "Label: value" fields, sections between dashed rules, sign-off. The payment receipt
  follows the lender's reference layout (Transaction Summary, Loan Payment Breakdown per loan, totals, Received by) and is
  asserted line by line in the tests of both apps. Releasing a loan (new, renewal, cash advance) has its own receipt:
  `get_release_receipt` issues a frozen snapshot (`loan_release_receipts`, numbered RL-…) the first time it is asked for,
  with the loan amount, the deductions, the cash released and the new loan's terms.
- **Loan account names:** every loan of a borrower is named "Regular Loan #n" or "Cash Advance #n (CA)" (`lf_loan_label`,
  `loans.type_seq`). The number is given when the loan is released (or migrated in running), counted per borrower and loan
  type, and never changes; drafts and cancelled applications take no number. Views, collection quotes and receipts carry
  `loan_label`; the apps use the same rule (`src/lib/loanLabel.ts`, `LoanLabel.kt`).
- **Borrower suspension:** `set_borrower_suspension` (permission `borrowers.archive`, reason required) sets
  `borrowers.suspended_at / suspension_reason`. A suspended borrower gets no new loan, renewal or cash advance, and a loan
  that was ready is not released (trigger `lf_loan_account_guard`); loans, balances and payments are untouched and repayments
  are recorded normally. `dashboard_summary`, `collections_summary` and the due/overdue lists leave their balances out;
  `suspended_borrowers_summary` and the dashboard's `suspended` block show them. Reactivating restores them everywhere.
- **Agreement form:** the borrower's profile photo is printed in the upper-left corner (EXIF orientation respected), the
  entered values are bold and up to 24 pt (twice the form's 12 pt), and each signature line has room for a 64 pt signature
  (twice the original 32 pt); a long repayment schedule continues on a second line. Agreements generated before
  keep their own layout and signature positions.
- **ID and ATM photos:** front and back of both (backs optional), with preview, retake and replace. The ID sides are on
  `borrower_identities`; the ATM sides are documents `atm_card` and `atm_card_back`.
- **Signing:** every signature pad has an Expand button that opens a full-screen signing area (Clear, Save, Back); Save
  and Back both carry the signature back to the pad (Back with nothing drawn leaves the pad as it was).
- **Printing:** every Print button (receipts, agreements, payment records, reports) opens one print popup
  (`features/printing/PrintDialog.tsx`, `PrintDialog.kt`) with Print via Bluetooth and Print / Save as PDF. Receipts go
  to thermal printers as ESC/POS text; full documents are rendered page by page, cropped to their content, fitted to
  the roll width (384 dots on 58 mm, 576 on 80 mm) and sent as ESC/POS raster images. Android keeps the registered
  printer connected (`PrinterHub`: connects when the app opens, reconnects on Bluetooth on/off, link loss and printer
  power-on, retries while the app is in front; with no printer registered, the only paired printer is taken). Each print
  on a Bluetooth Classic printer still uses a fresh connection (closed after the printer has taken the data): printers
  close idle connections without the phone noticing. The web
  remembers the printer and reconnects through `navigator.bluetooth.getDevices()` where the browser offers it;
  elsewhere the printer is chosen once per visit.
- **Amendments:** a signed agreement can never be overwritten; rescheduling creates an amendment snapshot and a new
  agreement version with its own signing process.

> A visually embedded signature is not a certificate-based digital signature. The design (frozen unsigned PDF, hashes,
> signing records) allows adding PAdES/certificate signing later.

## 4. Acceptance tests

| # | Scenario | Covered by |
|---|---|---|
| 1 | ₱50,000, 2%/month flat, 10 months → ₱10,000 interest, ₱60,000 total, ₱6,000/month | `tests/db/engine.test.ts` |
| 2 | Same loan, diminishing balance → interest decreases | `tests/db/engine.test.ts` |
| 3 | Agreement populated with borrower, terms, dates, schedule | `agreement_begin` render data test + PDF renderer |
| 4–6 | Mobile signing, lender signing, signatures embedded and persistent | signing workflow test (DB) + Edge Functions — verify end-to-end after deploy |
| 7 | Full installment payment → installment, ledger, receipt, balances | `tests/db/workflow.test.ts` |
| 8 | Partial payment remainder (with late penalty) | `tests/db/workflow.test.ts` |
| 9 | Duplicate payment prevented | `tests/db/workflow.test.ts` |
| 10 | Signed agreement cannot be modified | `tests/db/workflow.test.ts` |
| 11 | Collector cannot access settings / unassigned borrowers | `tests/db/workflow.test.ts` |
| 12 | Organization isolation | `tests/db/workflow.test.ts` |
| — | Super admin console, account suspension, no self sign-up | `tests/db/platform.test.ts` |

Run them with `npm run test:db`.

## 5. Android app (native)

`android/` is a native Android app (Kotlin + Jetpack Compose — not a WebView) with the same features, roles and
permissions as the web app. It calls the same Supabase project: the same RPCs, views, RLS policies, Edge Functions and
storage buckets, so every business rule is enforced by the server for both clients.

- **Real-time sync:** both clients subscribe to Supabase Realtime (`postgres_changes`, RLS-filtered) and re-load the
  visible screens when another device changes data. Apply migration `20261126000022_realtime_sync.sql`
  (`npx supabase db push`) to enable it; until then the app refreshes on resume and every 30 seconds.
- **Bluetooth thermal printing:** paired Bluetooth Classic (SPP) and BLE ESC/POS printers, 58 mm / 80 mm, plus Android
  system printing; receipts are built from the frozen receipt snapshot exactly like the web printout.
- **Signing links** (`https://<site>/sign/<token>`) open the native signing screen when the app is installed
  (`public/.well-known/assetlinks.json` verifies the link for the release signing key).

### Build

Requirements: JDK 17 and the Android SDK (Android Studio installs both).

```bash
cd android
cp supabase.properties.example supabase.properties   # same public URL + anon key as the web app
./gradlew assembleRelease                            # app/build/outputs/apk/release/app-release.apk
```

Release signing reads `android/keystore.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`). The
keystore and its passwords are not in git: **back them up** — every future update must be signed with the same key.
Debug builds can point at a local Supabase stack with `android/supabase.local.properties`.

### Publishing an update (in-app updates)

Installed apps (1.1 and later) check `https://<site>/downloads/latest.json` every time they are opened. When a newer
`versionCode` is published they show **Update available**, download the APK inside the app, verify its SHA-256, package
name and version, and open the Android installer (users allow "Install unknown apps" for LendFlow once). Android only
accepts an update signed with the same release key.

1. Bump `versionCode` (+1) and `versionName` in `android/app/build.gradle.kts`.
2. Add a `## <versionName>` section to `android/RELEASE_NOTES.md` (shown in the update prompt).
3. `cd android && ./gradlew assembleRelease && cd ..` (JDK 17; release signing from `keystore.properties`).
4. `npm run android:publish` — copies the APK to `public/downloads/`, writes `latest.json`, updates the sign-in page
   link (`ANDROID_APP` in `src/features/auth/AuthPages.tsx`) and removes older APKs (`--keep-old` keeps them).
   `--min <versionCode>` makes the update mandatory for older versions (no "Later").
5. Commit and deploy the web app; the update is offered as soon as the site is live.

Version 1.0 has no update check: tell its users once to download 1.1 from the sign-in page.

## 6. Compliance notice

Templates and calculations are configurable tools, not legal advice. Before production use, have the system and your
agreement templates reviewed for applicable Philippine requirements (SEC lending company rules and disclosure
requirements, Truth in Lending Act — R.A. 3765, Data Privacy Act — R.A. 10173, E-Commerce Act — R.A. 8792, fair debt
collection rules). A signed agreement is not automatically compliant.
