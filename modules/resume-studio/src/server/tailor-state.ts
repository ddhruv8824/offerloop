// Shared data for the Resume Studio tailoring graph. Each node returns only
// the fields it changes. Model credentials, the abort signal and the run log
// belong to execution context / the existing stream wrapper, not graph state.
import { Annotation } from "@langchain/langgraph";
import type {
  AtsResult, Gap, JdAnalysis, MasterProfile, RejectedChange, Resume,
  TailorChange, TailorReviewSummary,
} from "../lib/tailor/types";
import type { TailorPlan } from "./schemas";
import type { ProposedEdit } from "./validation";

// A stage replaces its list; appending would retain edits a reviewer removed.
const replaceArray = <T>() => Annotation<T[]>({
  reducer: (_previous, incoming) => incoming,
  default: () => [],
});

export const TailorStateAnnotation = Annotation.Root({
  // Inputs: available from the start.
  jdText: Annotation<string>(),
  resume: Annotation<Resume>(),
  master: Annotation<MasterProfile>(),

  // analyze_jd: the job requirements and whether the cache was used.
  jdAnalysis: Annotation<JdAnalysis | undefined>(),
  jdCached: Annotation<boolean | undefined>(),

  // write_edits and recruiter_review: the plan and the current draft.
  plan: Annotation<TailorPlan | undefined>(),
  edits: replaceArray<ProposedEdit>(),
  review: Annotation<TailorReviewSummary | undefined>(),

  // check: edits that can be applied, rejected edits, and questions about gaps.
  changes: replaceArray<TailorChange>(),
  rejected: replaceArray<RejectedChange>(),
  gaps: replaceArray<Gap>(),

  // score: the final resume and before/after ATS results.
  tailoredResume: Annotation<Resume | undefined>(),
  ats: Annotation<{ before: AtsResult; after: AtsResult } | undefined>(),
});

export type TailorState = typeof TailorStateAnnotation.State;
