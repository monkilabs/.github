// What the files of this action hand to each other. Types only: nothing here
// is left when it runs.
import type { Part, Unit } from '../../lib/units.ts';

/** A file a commit or a pull request changed. */
export interface ChangedFile {
  file: string;
  /** Where it was, when this renamed it. */
  from: string | null;
  /** Renamed, and not a byte of it changed. */
  moved: boolean;
  added: boolean;
  removed: boolean;
  /** GitHub's diff of it; null when there is none, or it is too long to show. */
  patch: string | null;
}

/** `shell` holds the empty test files of a new unit. */
export type ChangedPart = Part | 'shell';
export type ChangedParts = Map<Unit, Map<ChangedPart, ChangedFile[]>>;

export interface Commit {
  sha: string;
  message: string;
  author: { name: string; address: string };
  merge: boolean;
}

export type CommitWithFiles = Commit & { files: ChangedFile[] };

/** One commit of the default branch, with what it changed against the one before it. */
export interface MainlineCommit {
  sha: string;
  day: string;
  parent: string;
  subject: string;
  files: ChangedFile[];
}

/** Who wrote a commit, as the commit says. */
export interface Writer {
  models: string[];
  tools: string[];
  sessions: string[];
}
