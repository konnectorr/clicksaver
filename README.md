# ClickSaver — web app (step 1: accounts, workspaces, team, brands)

This folder is the deployable ClickSaver app.

| File | What it is |
|---|---|
| `index.html` | The whole app. Already contains your Supabase project URL and publishable key (safe to be public — the database's row-level security protects the data). |
| `vercel.json` | Security headers for Vercel. |
| `supabase/migrations/0001_auth_workspaces.sql` | The database: profiles, workspaces, members and roles, invitations, brands, plans, activity log, with row-level security. Already applied to your Supabase project. |

## What is live in this step
- Sign up with email + password (confirmation email), sign in, sign out, forgot / reset password
- Continue with Google (after the Google setup below)
- First workspace, workspace switcher, rename, delete, leave
- Team: invite links (7 days, exact email only, revoke, new link), roles, brand access, last-owner protection, seat limits
- Brands: add, edit, archive, restore, delete, plan brand limits, autopilot level (owners/admins only)
- Activity log written by the database

Still stored in the browser until the next steps: Brand Brain, posts and calendar, media, channels, analytics, inbox, reports.

## 1. Put it on Vercel (about 5 minutes)
1. Create a free account at github.com if you don't have one. Click **New repository**, name it `clicksaver`, keep it **Private**, create it.
2. On the new repository page click **uploading an existing file**, drag in `index.html`, `vercel.json`, `README.md` and the `supabase` folder, then **Commit changes**.
3. Go to vercel.com → **Add New… → Project** → import the `clicksaver` repository → **Deploy**. No build settings are needed.
4. Copy your site address, e.g. `https://clicksaver.vercel.app`.

## 2. Tell Supabase your site address
Supabase dashboard → your ClickSaver project → **Authentication → URL Configuration**
- **Site URL:** your Vercel address, e.g. `https://clicksaver.vercel.app`
- **Redirect URLs:** add `https://clicksaver.vercel.app/**` (and later your own domain the same way)

Without this, confirmation and password-reset emails link to the wrong place.

## 3. Turn on Google sign-in
1. console.cloud.google.com → create a project → **APIs & Services → OAuth consent screen** → External → app name "ClickSaver", your support email → save.
2. **Credentials → Create credentials → OAuth client ID** → Web application.
   - Authorized JavaScript origins: your Vercel address
   - Authorized redirect URI: `https://edszexhtytbklehuvpfl.supabase.co/auth/v1/callback` (shown in Supabase under Authentication → Sign In / Providers → Google)
3. Copy the Client ID and Client secret into Supabase → **Authentication → Sign In / Providers → Google** → enable → save.

## 4. Make yourself super admin (optional)
After you sign up once, run this in Supabase → SQL Editor (use your email):
```sql
update public.profiles set is_super_admin = true where email = 'you@example.com';
```

## 5. Emails
Supabase's built-in email sender is fine for testing but is rate-limited (a few emails per hour). Before launch, add your own SMTP (Resend or Postmark) under **Authentication → Emails → SMTP Settings**, and edit the templates there so they say ClickSaver.

## Legal pages (Terms, Privacy, Data deletion, Support)

Built into the app, effective 7 December 2026 (version `2026-12-07`):

| Page | Link to use in Meta, Google and LinkedIn app settings |
| --- | --- |
| Privacy Policy | `https://YOUR-VERCEL-DOMAIN/#privacy` |
| Terms of Service | `https://YOUR-VERCEL-DOMAIN/#terms` |
| Data deletion instructions | `https://YOUR-VERCEL-DOMAIN/#data-deletion` |
| Support / contact | `https://YOUR-VERCEL-DOMAIN/#support` |

- Sign-up requires ticking "I'm 18 or older and I agree to the Terms of Service and Privacy Policy". Google sign-up needs the same box.
- Every acceptance is stored in `legal_acceptances` (who, which version, when, how). `profiles.terms_version` holds the latest.
- Users who signed up before this, or after a future update, see an "accept the Terms" screen before the app.
- Account menu → Account and security → Delete account deletes the user and any workspace where they are the only member.
- Support page messages appear in Super admin → Support messages, with a Reply button that opens your email.

Run `supabase/migrations/0004_legal.sql` (Part 8 on the setup page) before deploying this version.

To change the Terms later: edit `js10.js`, set a new `LEGAL.version` date, and change `legal_version()` in a new migration to the same date. Everyone is asked to accept again on their next visit.

## AI (Claude) — server-side

Every AI feature calls the Supabase Edge Function `ai` (`supabase/functions/ai/index.ts`). The browser never holds an AI key.

The function:
- checks the user's sign-in, their role (owner, admin or editor) and their brand access
- checks the plan's monthly AI limit, whether a trial has ended, and a limit of 20 calls per user per minute
- adds the brand's AI brief from `build_brief`, so every answer is specific to the business
- calls Claude: `claude-sonnet-5-5` for writing, `claude-haiku-5-5` for quick tasks such as hashtags. Override with the `AI_MODEL_QUICK`, `AI_MODEL_DEFAULT` and `AI_MODEL_COMPLEX` secrets.
- retries once if the AI is busy, and repairs an answer that should be JSON but isn't
- logs every call (model, tokens, cost in USD) to `ai_usage`

To set it up:
1. Run `supabase/migrations/0005_ai.sql` (Part 9 on the setup page).
2. Deploy the function with JWT verification off: use the dashboard editor, or run `supabase functions deploy ai` (config.toml already sets this).
3. Add the secret `ANTHROPIC_API_KEY`.

## AI images for Instagram (Claude + OpenAI)

The `image` task of the `ai` function works in four steps:
1. Claude writes a detailed image prompt from the brand brief, the chosen style (Minimal, Funky & playful, Aesthetic or Educational), the post caption and the user's optional note.
2. OpenAI `gpt-image-2.6-flare` draws it: 1088×1360 (4:5) or 1024×1024, JPEG. Override the model with the `OPENAI_IMAGE_MODEL` secret.
3. The image is saved to the private Storage bucket `post-images/<workspace>/<brand>/`.
4. A signed link is returned, and the app adds the image to the brand's media library and to the post.

Usage and limits:
- Each image is logged in `ai_usage` with `task = 'image'`, plus the prompt-writing call as `image_prompt`.
- Images have their own monthly allowance per plan (`limits.images`) and don't use AI writing credits.
- The user can edit Claude's prompt and redraw.

To set it up:
1. Run `0006_images.sql` (Part 10 on the setup page).
2. Verify your OpenAI organization.
3. Add the secret `OPENAI_API_KEY`.
4. Redeploy the `ai` function.

## Plans and usage limits

Super admin → **Plans and limits** edits each plan's:
- price
- brands, social accounts, posts per month
- AI credits and AI images per month
- team seats and storage
- white-label reports

Saving calls `admin_save_plan` (`0007_plan_admin.sql`, Part 11). Only super admins can save, and every value is checked: whole numbers, 0 or more, and at least 1 brand and 1 seat.

Which limits are enforced where:
- **On the server now:** brands, team seats, AI credits and AI images.
- **In the app for now:** social accounts, posts per month and storage. These move to the server with the publishing step.

## Re-running migrations

- **Never re-run Part 0 on a live project:** it deletes every table.
- **Parts 6–11 are safe to run again.** If you re-run Part 6, run Part 7 again after it.
