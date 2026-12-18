// ClickSaver email layout: table-based HTML with inline styles so it renders the same in Gmail, Outlook and Apple Mail.
// Used by the notify function and by scripts/email-templates.ts (which writes the Supabase Auth templates).

export const BRAND = {
  ink: '#23213A', ink2: '#5D5976', ink3: '#8B87A3', line: '#E3DFEF', milk: '#F7F6FB', plum: '#6B4FD8',
  logo: 'https://clicksaver.org/assets/brand/social/logo.png', site: 'https://clicksaver.org',
  font: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
};

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const B = BRAND;
export const p = (html: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:${B.ink2}">${html}</p>`;
export const button = (href: string, label: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="border-radius:12px;background:${B.ink}"><a href="${href}" style="display:inline-block;padding:14px 26px;font-family:${B.font};font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:12px">${esc(label)}</a></td></tr></table>`;
export const code = (c: string, note = 'This code expires in 1 hour.') =>
  `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:4px 0 24px"><tr><td style="background:${B.milk};border:1px solid ${B.line};border-radius:14px;padding:18px 20px;text-align:center">
<div style="font-size:13px;color:${B.ink3};margin-bottom:6px">Or enter this code</div>
<div style="font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:30px;letter-spacing:8px;font-weight:700;color:${B.ink}">${c}</div>
<div style="font-size:12.5px;color:${B.ink3};margin-top:6px">${esc(note)}</div></td></tr></table>`;
export const rows = (items: [string, string][]) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:4px 0 24px;border:1px solid ${B.line};border-radius:14px;border-collapse:separate">${items.map(([k, v], i) =>
    `<tr><td style="padding:12px 16px;font-size:14px;color:${B.ink3};${i ? `border-top:1px solid ${B.line};` : ''}">${esc(k)}</td><td style="padding:12px 16px;font-size:14px;font-weight:600;color:${B.ink};text-align:right;${i ? `border-top:1px solid ${B.line};` : ''}">${v}</td></tr>`).join('')}</table>`;
export const small = (html: string) => `<p style="margin:0 0 12px;font-size:13px;line-height:1.55;color:${B.ink3}">${html}</p>`;
export const linkFallback = (href: string) => small(`Button not working? Paste this link into your browser:<br><a href="${href}" style="color:${B.plum};word-break:break-all">${href}</a>`);

export function layout({ preheader, title, body, footer }: { preheader: string; title: string; body: string; footer?: string }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:${B.milk};font-family:${B.font};-webkit-font-smoothing:antialiased">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${B.milk}"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px">
<tr><td style="padding:0 4px 20px"><a href="${B.site}" style="text-decoration:none;color:${B.ink}"><img src="${B.logo}" width="32" height="32" alt="" style="vertical-align:middle;border-radius:9px;border:0"> <span style="vertical-align:middle;font-size:19px;font-weight:700;letter-spacing:-0.3px;color:${B.ink}">clicksaver</span></a></td></tr>
<tr><td style="background:#ffffff;border:1px solid ${B.line};border-radius:20px;padding:36px 36px 22px">
<h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;letter-spacing:-0.4px;color:${B.ink};font-weight:700">${esc(title)}</h1>
${body}
</td></tr>
<tr><td style="padding:20px 8px 0;font-size:12.5px;line-height:1.6;color:${B.ink3};text-align:center">${footer ?? 'You’re getting this because of your ClickSaver account.'}<br>ClickSaver · <a href="${B.site}" style="color:${B.ink3}">clicksaver.org</a> · <a href="${B.site}/#privacy" style="color:${B.ink3}">Privacy</a></td></tr>
</table></td></tr></table></body></html>`;
}
