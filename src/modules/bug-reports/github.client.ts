import { Injectable, Logger } from '@nestjs/common';
import { env } from '../../config/env';
import { AppError } from '../../common/errors';

export type Repo = 'backend' | 'cms' | 'app';
export const REPOS: Repo[] = ['backend', 'cms', 'app'];

/** Thin GitHub REST client for the fix pipeline (dispatch, PRs, checks, merge). */
@Injectable()
export class GitHubClient {
  private readonly log = new Logger('GitHub');
  private readonly names: Record<Repo, string> = JSON.parse(env.GITHUB_REPOS);

  get configured() { return !!(env.GITHUB_TOKEN && env.GITHUB_OWNER); }
  repoName(r: Repo) { return this.names[r]; }
  repoOf(name: string): Repo | null { return REPOS.find((r) => this.names[r]?.toLowerCase() === name.toLowerCase()) ?? null; }

  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!this.configured) throw new AppError('INVALID_STATE', 'GitHub is not configured on this server');
    const res = await fetch(`${env.GITHUB_API_URL.replace(/\/$/, '')}${path}`, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'wehum-bugfix', ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) { this.log.warn(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`); throw new Error(`GitHub ${res.status}: ${text.slice(0, 200)}`); }
    return (text ? JSON.parse(text) : null) as T;
  }

  private r(repo: Repo) { return `/repos/${env.GITHUB_OWNER}/${this.names[repo]}`; }

  dispatch(payload: Record<string, unknown>) { return this.call('POST', `${this.r('backend')}/dispatches`, { event_type: 'bugfix', client_payload: payload }); }
  pull(repo: Repo, n: number) { return this.call<{ html_url: string; node_id: string; head: { sha: string; ref: string }; additions: number; deletions: number; changed_files: number; state: string; merged: boolean }>('GET', `${this.r(repo)}/pulls/${n}`); }
  pullFiles(repo: Repo, n: number) { return this.call<{ filename: string; previous_filename?: string; additions: number; deletions: number }[]>('GET', `${this.r(repo)}/pulls/${n}/files?per_page=100`); }
  checkRuns(repo: Repo, sha: string) { return this.call<{ check_runs: { status: string; conclusion: string | null }[] }>('GET', `${this.r(repo)}/commits/${sha}/check-runs?per_page=100`); }
  /** `sha` = the head that was checked: GitHub refuses (409) if the branch moved since. */
  merge(repo: Repo, n: number, title: string, sha: string) { return this.call<{ sha: string; merged: boolean }>('PUT', `${this.r(repo)}/pulls/${n}/merge`, { merge_method: 'squash', commit_title: title, sha }); }
  close(repo: Repo, n: number) { return this.call('PATCH', `${this.r(repo)}/pulls/${n}`, { state: 'closed' }); }
  /** Opens a revert PR for a merged PR (GraphQL only); it is never merged automatically. */
  async revert(nodeId: string, title: string) {
    const out = await this.call<{ data?: { revertPullRequest?: { revertPullRequest?: { url: string } } }; errors?: { message: string }[] }>('POST', '/graphql', {
      query: 'mutation($id: ID!, $title: String!) { revertPullRequest(input: { pullRequestId: $id, title: $title, draft: false }) { revertPullRequest { url } } }',
      variables: { id: nodeId, title },
    });
    if (out.errors?.length) throw new Error(out.errors[0]!.message);
    return out.data?.revertPullRequest?.revertPullRequest?.url ?? null;
  }
}

/** CI state of a commit from its check runs: any failure wins, then any unfinished, else success. No checks yet = pending. */
export function ciOf(runs: { status: string; conclusion: string | null }[]): 'pending' | 'success' | 'failure' {
  if (runs.some((r) => r.status === 'completed' && ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'].includes(r.conclusion ?? ''))) return 'failure';
  if (!runs.length || runs.some((r) => r.status !== 'completed')) return 'pending';
  return 'success';
}
