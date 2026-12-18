# Gmail (connected service)

Connects **one Google account** to Box Turtle with **read-only** access to its mail
(`https://www.googleapis.com/auth/gmail.readonly`: it can't send, change or delete anything). The sign-in stays on
this computer, in `~/.config/box-turtle/credentials/gmail/` (mode 600). Turtles never receive it, and it never
appears in logs, Activity or backups.

This release only connects the account: turtles can't read mail yet. That comes with Gmail access for turtles (#55),
the email archive (#49) and the email trigger (#72).

## Set up your Google OAuth client (once)
Box Turtle doesn't ship a Google client: you use your own, so the access is between your Google account and your
own Google Cloud project.

1. Open <https://console.cloud.google.com/>, create a project (any name, such as "Box Turtle").
2. **APIs & Services → Library**: enable the **Gmail API**.
3. **Google Auth Platform → Branding** (the OAuth consent screen): an app name, your address as support and
   developer contact. **Audience**: External, and add your own Google address as a **test user**.
4. **Data Access**: add the scope `https://www.googleapis.com/auth/gmail.readonly`, nothing else.
5. **Clients → Create client**: type **Desktop app**. Copy its **Client ID** and **Client secret**.

## Connect
1. In Box Turtle, open **Connections**. On the **Gmail** card, turn it on (**Enable**) if it is off.
2. Paste the client ID and secret into its Sign-in section and **Save settings**.
3. **Sign in with Google**, choose your account, and allow read access. Google sends you back to Box Turtle's page,
   which names the account; **Back to Box Turtle**.

The card then shows **Connected: Signed in as you@gmail.com**.

## What the card's states mean
| State | Meaning | What to do |
|---|---|---|
| **Not set up** | No sign-in yet, or the client isn't entered | Enter the client, then **Sign in with Google** |
| **Connected** | Signed in; Box Turtle refreshes the access by itself | Nothing |
| **Action required** | Google refused the stored sign-in: you removed the access in your Google account, changed the client, or it expired | **Sign in again** |
| **Disabled** | Turned off on this computer | **Enable** |

**Sign out** removes the access at Google and forgets the tokens. Any mail archive in
`~/.local/share/box-turtle/gmail/` is kept. **Remove…** keeps it too unless you choose **Forget**.

## Testing status lasts 7 days
While your consent screen's publishing status is **Testing**, Google ends the sign-in after 7 days and the card
shows **Action required**. To avoid signing in weekly, set **Audience → Publish app** (In production). Google then
shows an "unverified app" warning when you sign in, because the project isn't reviewed: it is your own app, so
continue. Verification is only needed to let other people use your client.

## If Google refuses the sign-in
- "redirect_uri_mismatch" or "doesn't accept Box Turtle's callback address": the client isn't a **Desktop app**.
  Create one of that type.
- "access_denied" or "the sign-in was cancelled": your address isn't a test user (step 3), or you didn't allow access.
- "Google gave no lasting sign-in": remove Box Turtle's access in your Google account (**Security → Your connections
  to third-party apps**), then sign in again.

## For developers
- `worker/main.py`: Python standard library only. OAuth 2.0 authorization code with PKCE, `access_type=offline` for a
  refresh token, refreshes access tokens itself, checks the account with Gmail's profile address, and revokes at
  Google on sign out.
- `tests/fake_google.py`: a stand-in for Google's token, revoke and Gmail profile addresses on this computer. The
  worker uses it only when `BT_GMAIL_GOOGLE` is a `http://127.0.0.1:` address (the contract test sets it).
- Test: `python3 -I scripts/extension-test.py extensions/gmail` (from the repository's top folder; `--hash` after a
  change).
