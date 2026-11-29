# LendFlow for Android — release notes

Each section is shown in the in-app update prompt (scripts/publish-android.mjs reads the section
matching versionName in app/build.gradle.kts). Keep it short and in plain language.

## 1.1
• Full-screen layout: status bar, navigation buttons and the New loan button display correctly.
• Several active loans per borrower: create an additional loan or renew only the loan you choose (turn it on in Settings).
• Go back to any step of a new loan to fix details; figures and the agreement are recalculated.
• Unfinished loans are saved as drafts you can continue or discard; double taps no longer create duplicates.
• Borrowers can sign in person or by link — on the new loan screen and from Loan Applications.
• Updates now download and install inside the app.
