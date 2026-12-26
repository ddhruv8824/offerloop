import assert from "node:assert/strict";
import { test } from "node:test";
import { END, START, StateGraph } from "@langchain/langgraph";

import { assignIds, buildMasterProfile } from "../src/server/structure";
import { TailorStateAnnotation } from "../src/server/tailor-state";
import type { ProposedEdit } from "../src/server/validation";

test("tailoring state preserves inputs and replaces draft edits", async () => {
  const resume = assignIds({ summary: "Backend developer", skills: ["TypeScript"] });
  const master = buildMasterProfile(resume);
  const draft: ProposedEdit = { op: "rewrite_summary", after: "A draft summary" };
  const finalEdit: ProposedEdit = { op: "rewrite_summary", after: "A reviewed summary" };

  // Small test graph only: neither calls an AI provider nor touches Postgres.
  const graph = new StateGraph(TailorStateAnnotation)
    .addNode("draft", (state) => {
      assert.deepEqual(state.edits, []);
      return { edits: [draft] };
    })
    .addNode("review", (state) => {
      assert.deepEqual(state.edits, [draft]);
      return { edits: [finalEdit] };
    })
    .addEdge(START, "draft")
    .addEdge("draft", "review")
    .addEdge("review", END)
    .compile();

  const result = await graph.invoke({ jdText: "TypeScript engineer", resume, master });
  assert.equal(result.jdText, "TypeScript engineer");
  assert.deepEqual(result.resume, resume);
  assert.deepEqual(result.master, master);
  assert.deepEqual(result.edits, [finalEdit]);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.rejected, []);
  assert.deepEqual(result.gaps, []);
});
