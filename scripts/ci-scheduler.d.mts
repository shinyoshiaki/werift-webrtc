import type { ChildProcess } from "node:child_process";

export type Step = {
  name: string;
  cwd: string;
  script: string;
  command?: [string, string[]];
  env?: Record<string, string>;
  required?: boolean;
};
export type Result = {
  step: Step;
  code: number;
  ms: number;
  output: string;
  skipped?: boolean;
};
export type Phase = { title: string; lanes: Step[][]; limit?: number };
export type Runtime = {
  runStep: (step: Step, stream: boolean) => Promise<Result>;
  log: (text: string) => void;
  heartbeatMs?: number;
};

export const seconds: (ms: number) => string;
export function runStep(
  step: Step,
  stream: boolean,
  context: {
    root: string;
    log: (text: string) => void;
    children?: Set<ChildProcess>;
  },
): Promise<Result>;
export function runPhase(phase: Phase, runtime: Runtime): Promise<Result[]>;
export function runPlan(plan: Phase[], runtime: Runtime): Promise<Result[]>;
export function report(
  results: Result[],
  totalMs: number,
  log: (text: string) => void,
): number;
