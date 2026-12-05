# Signing in, and signing out

The portal is for the people who have an account on Blueprint. You sign in with the name and the password of your account. The portal keeps them for as long as the tab is open, and forgets them when you sign out or close the tab.

## Signing in

1. Open the portal. If you are not signed in, the sign-in page opens.
2. Enter your **Name** and your **Password**.
3. Choose **Sign in**.

The portal asks Blueprint whether it knows the name and the password. When it does, you are signed in, and the portal brings you back to what you asked for: the page you opened, or the home page.

The portal keeps the name and the password as it sent them, for this tab alone: a page that is loaded again in the same tab finds you signed in, and another tab of the same browser does not.

If you have no account, ask the person who administers Blueprint for one. After three attempts that Blueprint does not recognise, the page says so too.

## When it does not work

What the page says, and what to do:

- **Enter your name and your password.** One of the two is empty.
- **A name has no colon.** The name of an account has no `:` in it. Check what you typed.
- **The name or the password is not recognised.** Blueprint does not know this name with this password. Check the spelling and the caps lock.
- **Too many attempts. This page tries again in N seconds.** Blueprint was asked too often. The page tries again by itself when the time is over; you need do nothing.
- **Blueprint is not ready.** Blueprint is starting, or it is being maintained. Choose **Retry** in a moment.
- **The API could not be reached.** The portal could not reach Blueprint. The page says at which address it looked. Choose **Retry**; if it stays that way, tell the person who administers Blueprint.
- **Any other refusal.** Blueprint refused the call and said why. The page shows what it said and a **request id**, which the person who administers Blueprint can find in the log. Choose **Retry** to try again.

## Signing out

At the top right, choose the button with your name on it, then **Sign out**. The portal forgets what it kept, and the sign-in page opens.

## How the credentials travel

The portal sends your name and password to Blueprint with every call, as the [guide describes for a client](../guide/credentials.md). It sends them to one address only, the one in `config.json`: a call that is redirected elsewhere is not followed.

Blueprint answers `401` when it does not know the credentials, and never asks the browser to show its own dialog for a name and a password. If Blueprint no longer knows the credentials while you work, because the account was removed or its password changed, the portal forgets them and opens the sign-in page again.
