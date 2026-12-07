import { env } from '../../config/env';

/** Alert emails to BUG_ALERT_EMAILS (spec §5). Plain text plus a simple HTML copy. */
export interface AlertReport { id: string; code: string; type: string; severity: string | null; title: string | null; description: string; screen: string | null; flavor: string; context: Record<string, unknown>; username: string | null; userId: string }
export interface AlertRun { summary?: string | null; reason?: string | null; runUrl?: string | null; prs?: { repo: string; url: string }[]; releaseTarget?: string[] }
export type AlertKind = 'new' | 'started' | 'approval' | 'deployed' | 'app_release' | 'failed';

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const headline = (r: AlertReport) => (r.title ?? r.description.split('\n')[0]!).slice(0, 80);

export function alertMail(kind: AlertKind, r: AlertReport, run: AlertRun = {}, screenshotUrl?: string | null) {
  const cms = `${env.ADMIN_APP_URL.replace(/\/$/, '')}/bug-reports?id=${r.id}`;
  const prs = (run.prs ?? []).map((p) => `${p.repo}: ${p.url}`);
  const subject = {
    new: `[WeHum][${cap(r.severity ?? 'new')}][${cap(r.type)}] ${r.code} ${headline(r)}`,
    started: `[WeHum][${cap(r.severity ?? '')}][${cap(r.type)}] ${r.code} ${headline(r)}: fixing now`,
    approval: `[WeHum] ${r.code} fix ready: approval needed`,
    deployed: `[WeHum] ${r.code} fixed and live (${(run.releaseTarget ?? []).filter((t) => t !== 'app').join(', ') || 'server'})`,
    app_release: `[WeHum] ${r.code} fixed in code: app update needed`,
    failed: `[WeHum] ${r.code} could not be fixed automatically`,
  }[kind];
  const c = r.context as { appVersion?: string; deviceModel?: string; osVersion?: string; platform?: string };
  const lines = [
    `${r.code} · ${r.type}${r.severity ? ` · ${r.severity}` : ''} · ${r.flavor} build`,
    `Tester: ${r.username ?? '(no username)'} (${r.userId}) · app ${c.appVersion ?? '?'} · ${[c.platform, c.osVersion, c.deviceModel].filter(Boolean).join(' ') || 'device ?'}`,
    r.screen ? `Screen: ${r.screen}` : null,
    '', r.description, '',
    screenshotUrl ? `Screenshot (link works 7 days): ${screenshotUrl}` : null,
    kind === 'started' ? 'A fix was started automatically. Release needed: decided when the fix is ready.' : null,
    kind === 'new' ? 'No fix was started automatically (auto-fix off, daily cap reached, or GitHub not configured). Start it from the CMS.' : null,
    run.reason ? `Reason: ${run.reason}` : null,
    run.summary ? `Summary:\n${run.summary}` : null,
    prs.length ? `Pull requests:\n${prs.join('\n')}` : null,
    run.releaseTarget?.length ? `Release: ${run.releaseTarget.map((t) => (t === 'app' ? 'app (store update needed)' : `${t} (auto deploy)`)).join(', ')}` : null,
    kind === 'app_release' ? 'Include it in the next app build.' : null,
    run.runUrl ? `Run: ${run.runUrl}` : null,
    '', `Open in the CMS: ${cms}`,
  ].filter((l): l is string => l !== null);
  const text = lines.join('\n');
  const html = `<div style="font-family:-apple-system,Arial,sans-serif;font-size:14px;line-height:1.5">${lines.map((l) => (l ? esc(l).replace(/(https?:\/\/\S+)/g, '<a href="$1">$1</a>') : '<br>')).join('<br>')}</div>`;
  return { subject, text, html };
}
