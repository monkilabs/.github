// The GitHub API, as far as this action needs it: which pull request brought a
// commit, and that pull request's own commits and files. A squash merge leaves
// one commit whose message may have lost the trailers; the pull request still
// has them.
//
// An answer that is missing or has another shape ends the run. Treating it as
// "no pull request" would write a guess into a record that looks like a fact.
import { InputError } from './config.ts';
import type { ChangedFile, Commit } from './types.ts';

const PER_PAGE = 100;
/** Where GitHub stops listing: a list this long may be cut. */
const MAX_COMMITS = 250;
const MAX_FILES = 3000;
const SHA = /^[0-9a-f]{40}$/;

const encodePath = (file: string) => file.split('/').map(encodeURIComponent).join('/');

export type Api = ReturnType<typeof createApi>;

export function createApi({ url, token, repository }: { url: string; token: string; repository: string }, { sleep }: { sleep: (ms: number) => Promise<unknown> }) {
  const request = async (pathname: string, accept: string) => {
    const target = `${url.replace(/\/+$/, '')}/repos/${repository}${pathname}`;
    for (let attempt = 1; ; attempt += 1) {
      let problem: string;
      try {
        const res = await fetch(target, {
          headers: { Accept: accept, Authorization: `Bearer ${token}`, 'User-Agent': 'unit-record', 'X-GitHub-Api-Version': '2022-11-28' },
        });
        // Read here, so a connection that breaks mid-answer is retried too.
        const text = await res.text();
        if (res.status < 500) return { status: res.status, text };
        problem = `HTTP ${res.status}`;
      } catch (error) {
        problem = (error as Error).message;
      }
      if (attempt === 3) throw new InputError(`The GitHub API did not answer ${pathname}: ${problem}`);
      await sleep(attempt * 2000);
    }
  };

  /**
   * The JSON answer; null for a status in `missing`. Any other failure ends the
   * run. Its type is `any`, because only the checks below know what GitHub sent.
   */
  const json = async (pathname: string, missing: number[] = []): Promise<any> => {
    const { status, text } = await request(pathname, 'application/vnd.github+json');
    if (missing.includes(status)) return null;
    if (status !== 200) throw new InputError(`GitHub answered HTTP ${status} for ${pathname}. The job needs contents: read and pull-requests: read.`);
    try {
      return JSON.parse(text);
    } catch {
      throw new InputError(`GitHub's answer for ${pathname} is not JSON.`);
    }
  };

  const wrongShape = (what: string) => new InputError(`GitHub's answer for ${what} does not have the expected shape.`);

  /** Every page of a list, up to `max` entries; `pick` finds the list in a page. */
  const pages = async (pathname: string, max: number, pick = (body: any) => body) => {
    const all: any[] = [];
    for (let page = 1; all.length < max; page += 1) {
      const list = pick(await json(`${pathname}?per_page=${PER_PAGE}&page=${page}`));
      if (!Array.isArray(list)) throw wrongShape(pathname);
      all.push(...list);
      if (list.length < PER_PAGE) break;
    }
    return { all, complete: all.length < max };
  };

  const readFile = (entry: any): ChangedFile => {
    if (typeof entry?.filename !== 'string') throw wrongShape('a changed file');
    const from = entry.status === 'renamed' && typeof entry.previous_filename === 'string' ? entry.previous_filename : null;
    return {
      file: entry.filename,
      from,
      moved: from !== null && entry.changes === 0,
      added: entry.status === 'added' || entry.status === 'copied',
      removed: entry.status === 'removed',
      patch: typeof entry.patch === 'string' ? entry.patch : null,
    };
  };

  return {
    /** The number of the merged pull request that brought a commit to the default branch, or null. */
    async pullOf(sha: string, subject: string): Promise<number | null> {
      // 422 is GitHub's answer for a commit it does not have, as in a run
      // before the push.
      const pulls = (await json(`/commits/${sha}/pulls?per_page=${PER_PAGE}`, [422])) ?? [];
      if (!Array.isArray(pulls)) throw wrongShape(`the pull requests of ${sha}`);
      const merged = pulls.filter((pull) => pull?.merged_at && Number.isInteger(pull.number));
      const found = merged.find((pull) => pull.merge_commit_sha === sha) ?? merged[0];
      if (found) return found.number;
      // That list can lag the merge by some seconds, and this job starts right
      // after it. The merge commit's subject names the pull request; whether it
      // is the one is for GitHub to say.
      const named = /\(#(\d+)\)$|^Merge pull request #(\d+) /.exec(subject);
      if (!named) return null;
      const number = Number(named[1] ?? named[2]);
      const pull = await json(`/pulls/${number}`, [404]);
      return pull?.merged_at && pull.merge_commit_sha === sha ? number : null;
    },

    /** A pull request's own commits, oldest first, without their files. */
    async commitsOf(number: number) {
      const { all, complete } = await pages(`/pulls/${number}/commits`, MAX_COMMITS);
      const commits = all.map((entry): Commit => {
        if (!SHA.test(entry?.sha ?? '') || typeof entry.commit?.message !== 'string' || !Array.isArray(entry.parents)) {
          throw wrongShape(`the commits of #${number}`);
        }
        return {
          sha: entry.sha,
          message: entry.commit.message,
          author: { name: String(entry.commit.author?.name ?? ''), address: String(entry.commit.author?.email ?? '') },
          merge: entry.parents.length > 1,
        };
      });
      return { commits, complete };
    },

    async filesOfPull(number: number) {
      const { all, complete } = await pages(`/pulls/${number}/files`, MAX_FILES);
      return { files: all.map(readFile), complete };
    },

    async filesOfCommit(sha: string) {
      const { all, complete } = await pages(`/commits/${sha}`, MAX_FILES, (body) => body?.files);
      return { files: all.map(readFile), complete };
    },

    /** A file's text on a branch, or null when the branch does not have it. */
    async textOn(branch: string, file: string) {
      const pathname = `/contents/${encodePath(file)}?ref=${encodeURIComponent(branch)}`;
      const { status, text } = await request(pathname, 'application/vnd.github.raw+json');
      if (status === 404) return null;
      if (status !== 200) throw new InputError(`GitHub answered HTTP ${status} for ${pathname}. The job needs contents: read.`);
      return text;
    },
  };
}
