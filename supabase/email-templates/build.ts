// Writes the Supabase Auth email templates (Authentication → Emails → Templates) in the ClickSaver layout.
// Run: node supabase/email-templates/build.ts   (Node 22+). Paste each .html into the matching template.
import { writeFileSync } from 'node:fs';
import { layout, p, button, code, small, linkFallback } from '../functions/notify/layout.ts';

const hi = '{{ if .Data.name }}Hi {{ .Data.name }},{{ else }}Hi there,{{ end }}';
const T: Record<string, { subject: string; html: string }> = {
  confirmation: {
    subject: 'Confirm your ClickSaver account',
    html: layout({
      preheader: 'One click and your ClickSaver account is ready.',
      title: 'Confirm your email',
      body: p(hi) + p('Thanks for signing up for ClickSaver. Confirm your email address to finish creating your account.') +
        button('{{ .ConfirmationURL }}', 'Confirm email') + code('{{ .Token }}') + linkFallback('{{ .ConfirmationURL }}') +
        small('Didn’t sign up for ClickSaver? You can ignore this email.'),
    }),
  },
  magic_link: {
    subject: 'Your ClickSaver sign-in code',
    html: layout({
      preheader: 'Use this code or link to sign in to ClickSaver.',
      title: 'Sign in to ClickSaver',
      body: p('Use the button or the code below to sign in. Both work once.') +
        button('{{ .ConfirmationURL }}', 'Sign in') + code('{{ .Token }}') + linkFallback('{{ .ConfirmationURL }}') +
        small('Didn’t try to sign in? You can ignore this email. Your account is safe.'),
    }),
  },
  recovery: {
    subject: 'Reset your ClickSaver password',
    html: layout({
      preheader: 'Choose a new password for your ClickSaver account.',
      title: 'Reset your password',
      body: p(hi) + p('We got a request to reset the password for {{ .Email }}. Use the button or the code below to choose a new one.') +
        button('{{ .ConfirmationURL }}', 'Choose a new password') + code('{{ .Token }}') + linkFallback('{{ .ConfirmationURL }}') +
        small('Didn’t ask to reset your password? You can ignore this email. Your password stays the same.'),
    }),
  },
  email_change: {
    subject: 'Confirm your new email for ClickSaver',
    html: layout({
      preheader: 'Confirm the new email address on your ClickSaver account.',
      title: 'Confirm your new email',
      body: p('You asked to change your ClickSaver sign-in email from {{ .Email }} to <b style="color:#23213A">{{ .NewEmail }}</b>. Confirm the change:') +
        button('{{ .ConfirmationURL }}', 'Confirm new email') + code('{{ .Token }}') + linkFallback('{{ .ConfirmationURL }}') +
        small('Didn’t ask for this? Ignore this email and your sign-in email stays the same.'),
    }),
  },
  reauthentication: {
    subject: 'Your ClickSaver verification code',
    html: layout({
      preheader: 'Enter this code to confirm it’s you.',
      title: 'Confirm it’s you',
      body: p('Enter this code in ClickSaver to confirm the change you’re making.') + code('{{ .Token }}', 'This code expires soon. Never share it with anyone.') +
        small('Didn’t ask for a code? Someone may know your password. Change it from Account and security.'),
    }),
  },
  invite: {
    subject: 'You’re invited to ClickSaver',
    html: layout({
      preheader: 'Accept your invitation to ClickSaver.',
      title: 'You’re invited to ClickSaver',
      body: p('You’ve been invited to create a ClickSaver account for {{ .Email }}.') +
        button('{{ .ConfirmationURL }}', 'Accept invitation') + linkFallback('{{ .ConfirmationURL }}') +
        small('Not expecting this? You can ignore this email.'),
    }),
  },
};
const dir = new URL('.', import.meta.url).pathname;
for (const [k, v] of Object.entries(T)) writeFileSync(`${dir}${k}.html`, v.html);
writeFileSync(`${dir}subjects.json`, JSON.stringify(Object.fromEntries(Object.entries(T).map(([k, v]) => [k, v.subject])), null, 1));
console.log('wrote', Object.keys(T).join(', '));
