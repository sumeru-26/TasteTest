// What the server sends to the results page. Types only, shared by both.

export type Key = 'a' | 'b';
export type Vote = Key | 'tie';
export type Status = 'pending' | 'running' | 'done' | 'failed';
export type Position = 'left' | 'right';

export interface SideView {
  position: Position;
  status: Status;
  error: string | null;
  url: string | null;
}

export interface RevealedSideView extends SideView {
  key: Key;
  skills: string[];
  usedSkills: string[];
  model: string | null;
  costUsd: number | null;
  durationMs: number | null;
  turns: number | null;
  outputTokens: number | null;
}

interface RunViewBase {
  id: string;
  createdAt: string;
  prompt: string;
  blind: boolean;
}

/** A hidden run has no field that could tell which side is which. */
export type RunView =
  | (RunViewBase & { revealed: false; vote: null; sides: SideView[] })
  | (RunViewBase & { revealed: true; vote: Vote | null; sides: RevealedSideView[] });

export interface RunSummary {
  id: string;
  createdAt: string;
  prompt: string;
  vote: Vote | null;
  /** Skill names of the side that won, for the list of past runs. */
  winner: string[] | null;
}
