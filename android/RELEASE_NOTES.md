# LendFlow for Android — release notes

Each section is shown in the in-app update prompt (scripts/publish-android.mjs reads the section
matching versionName in app/build.gradle.kts). Keep it short and in plain language.

## 1.21
• Includes the Bluetooth printing fix from 1.20 (each print uses a fresh connection) and the Test print button.
• Updates are noticed sooner: the app checks every time it is opened and every 20 minutes while it stays open.

## 1.20
• Fixed: printing to a Bluetooth printer that shows "Connected" but printed nothing. Each print now uses a fresh connection to the printer, like before, while the printer still connects by itself.
• New "Test print" in the print card prints a short test slip.

## 1.19
• Print anything — receipts, agreements, payment records and reports: a print card lets you choose Print via Bluetooth or Print / Save as PDF.
• Your Bluetooth printer is remembered and connects by itself: when the app opens, when the printer is turned off and on again, and after the phone or tablet restarts. The print card shows whether it is connected.
• Agreements and other full pages can now go to the Bluetooth printer too (shrunk to the roll width).

## 1.18
• Agreements: the borrower's and lender's names, dates, amounts and the other entered details are printed up to twice as large, and signatures twice their original size. The repayment schedule keeps the pay days on a second line.
• Full-screen signature: Back now keeps the signature you drew, just like Save.

## 1.17
• Every loan has an account name everywhere: Regular Loan #1, Regular Loan #2, Cash Advance #1 (CA). Receipts show it too.
• Suspend or reactivate a borrower from the profile (a reason is needed). A suspended borrower gets no new loan, renewal or cash advance; payments are still recorded and their balance is kept in a separate Suspended summary.
• A clearer dashboard: what to collect today and this week, money in and out, and what is still owed.
• ID and ATM card: take or upload the front and the back (back optional), preview, retake or replace.
• Agreements show the borrower's photo, larger bold details and bigger signatures.
• Expand the signature box to sign on a full screen; Save brings the signature back.

## 1.16
• Renewals now deduct the full settlement balance of the previous loan: remaining principal, outstanding interest, charges and penalties. Flat loans include all remaining interest; diminishing loans only interest due or earned so far.
• You see each amount, the new loan amount and the cash to release. If the new loan is not enough, the shortfall is shown and the renewal cannot continue.
• A renewal settlement is marked "Renewal" and is no longer counted as cash collected.
• When you choose a borrower for a loan or cash advance, the list shows what they already have, like "2 Regular Loans" and "1 CA".

## 1.15
• Faster agreements: photos are made smaller and sent together, and the button shows what is being done.
• Faster signing: the next signature box appears as soon as a signature is saved.
• The agreement stays on screen while the signed copy is being prepared; its first page shows sooner.

## 1.14
• Complete Lending: the Preview step is removed. Making a loan is now Borrower, Loan details, Agreement. The payment schedule and rate disclosure are beside the loan details.
• The keyboard no longer covers the borrower list when you start a loan.

## 1.13
• Making a loan is shorter: Borrower, Loan details, Agreement & signature, Release. The Review step is gone; you check the figures beside the loan details and in the agreement.
• The borrower signs right after reading the agreement, with no separate confirmation. After the last signature the Release step opens by itself, then the receipt.
• ATM money not enough? Enter what was withdrawn: all of it is deducted, the oldest due loan first. The app shows what stays unpaid and the late penalty that follows.
• The amount due is filled in when you record a payment.
• Dashboard and Payments & Collections: cards are grouped (To do today, Money in and out, Loans now, To collect, Collected).
• Phone held sideways: the menu moves to the side and pages use two columns. Tablets use the full width.

## 1.12
• Phones and tablets: turning the device no longer clears what you typed, a receipt that is open, or a signature already drawn.
• The release receipt now also appears when you release a loan from the last step of New loan, Reloan / Renew or Cash advance.
• Payment schedules fit the screen: on phones the due date and payment come first; on tablets no column is cut off.
• Receipts on 58 mm paper: long lines show the amount on the next line, the same as the printout.
• Cash advances show their interest as one-time, not per month.

## 1.11
• The REPRINT line is removed: a receipt printed again looks exactly like the first print.

## 1.10
• One receipt everywhere: the payment's page and a loan's payment history now show and print the same receipt as when the payment was recorded.
• Download PDF saves that same receipt.

## 1.9
• New payment receipt layout: Transaction Summary (ATM withdrawal, loan payment deduction, cash returned to borrower), then the Loan Payment Breakdown with the payment deducted and outstanding balance of each loan, and the totals.
• Release receipt: when you release a new loan, a renewal or a cash advance, a receipt shows the loan amount, what was deducted and the cash released, with a line for the borrower to sign.
• Print a release receipt again any time from the loan's Actions menu.

## 1.8
• Collect all of a borrower's loans at once: every active loan and cash advance is ticked when you record a payment. Untick any that is not being paid.
• One ATM withdrawal covers them all: the total of the ticked loans is deducted and the remaining amount to return is shown.
• One receipt lists each loan (Loan 1, Loan 2, Cash advance) with the amount deducted and its balance, then the total deducted and the remaining amount.
• New agreement: the Personal Loan Agreement Form. Signatures are placed on the form's own signature lines, followed by the loan details and repayment schedule.
• New loan fields for the form: Collateral and Place where loan is made.

## 1.7
• The co-maker is never assumed: cash advances and other loans start with "Proceed without co-maker" selected, and you choose if one is needed.
• A loan already waiting for a co-maker's signature can also proceed without one.
• On the web app: import many existing borrowers and loans at once from an Excel file.

## 1.6
• Recording a payment is simpler: choose the person, then tap the loan being paid. Each loan and cash advance is a card with its due date and amount.
• After a payment, record another one for the same person without searching again.

## 1.5
• New Cash advance card when you tap New loan: pick the borrower from the list, then enter the amount and collection date.
• The New loan menu is shorter, so every choice fits on small phones.

## 1.4
• Migrate existing borrowers and loans: enter a loan released before LendFlow with its past payments and balance, and keep collecting on its original schedule.
• The co-maker is your choice: a simple on/off switch, off by default.
• Tablets: lists, forms and tables now use the whole screen correctly.
• Keyboard: the field you are typing in stays visible on every screen and in pop-ups, and the Next key moves to the next field.

## 1.3
• Clearer loan computation: loan amount, processing fee, net amount released, interest and total repayment are shown before you save.
• Updated wording: the co-maker is optional and the interest rate is prefilled from Settings and can be changed per loan.
• Same terms as the web app for cash advances, renewals and additional loans.

## 1.2
• Cash advance (CA): one payment on a collection date you choose (15–30+ days); the one-time interest and total payable are calculated automatically.
• The interest rate is prefilled from Settings; the owner (and staff with permission) can change it for an individual loan before it is signed.
• The co-maker is optional; without one, the agreement leaves out the co-maker section and signature.

## 1.1
• Full-screen layout: status bar, navigation buttons and the New loan button display correctly.
• Several active loans per borrower: create an additional loan or renew only the loan you choose (turn it on in Settings).
• Go back to any step of a new loan to fix details; figures and the agreement are recalculated.
• Unfinished loans are saved as drafts you can continue or discard; double taps no longer create duplicates.
• Borrowers can sign in person or by link — on the new loan screen and from Loan Applications.
• Updates now download and install inside the app.
