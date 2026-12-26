import assert from "node:assert/strict";
import { test } from "node:test";
import { END, START, StateGraph } from "@langchain/langgraph";

import type { JdAnalysis } from "../src/lib/tailor/types";
import { resolveConfig, type RunOptions } from "../src/server/models";
import { JDAnalysis } from "../src/server/schemas";
import { assignIds, buildMasterProfile } from "../src/server/structure";
import { createAnalyzeJdNode } from "../src/server/tailor-nodes";
import { TailorStateAnnotation } from "../src/server/tailor-state";

test("JD node calls the model on a cache miss, then reuses the analysis", async () => {
  const rows = new Map<string, JdAnalysis>();
  const analysis = JDAnalysis.parse({ role_title: "Backend engineer", must_have_skills: ["TypeScript"] });
  const llm = resolveConfig("openai", "gpt-4.1-mini", "sk-test");
  const controller = new AbortController();
  let calls = 0;
  const ask = (async (_cfg, schema, _prompt, options) => {
    assert.equal(schema, JDAnalysis);
    assert.equal(options?.signal, controller.signal);
    calls++;
    return schema.parse(analysis);
  }) as NonNullable<RunOptions["ask"]>;
  const node = createAnalyzeJdNode(llm, { ask, signal: controller.signal }, {
    read: async (key) => rows.get(key) ?? null,
    write: async (key, value) => { rows.set(key, value); },
  });
  const graph = new StateGraph(TailorStateAnnotation)
    .addNode("analyze_jd", node)
    .addEdge(START, "analyze_jd")
    .addEdge("analyze_jd", END)
    .compile();
  const resume = assignIds({ skills: ["TypeScript"] });
  const input = { jdText: "Backend engineer", resume, master: buildMasterProfile(resume) };

  const first = await graph.invoke(input);
  assert.deepEqual(first.jdAnalysis, analysis);
  assert.equal(first.jdCached, false);
  assert.equal(calls, 1);
  assert.equal(rows.size, 1);
  assert.match([...rows.keys()][0], /^v2-[a-f0-9]{64}$/);
  assert.deepEqual(first.resume, resume);

  const second = await graph.invoke({ ...input, jdText: "  BACKEND   engineer " });
  assert.deepEqual(second.jdAnalysis, analysis);
  assert.equal(second.jdCached, true);
  assert.equal(calls, 1);
});

test("a failed model call is not cached", async () => {
  const llm = resolveConfig("openai", "gpt-4.1-mini", "sk-test");
  let writes = 0;
  const ask = (async () => { throw new Error("Model unavailable"); }) as NonNullable<RunOptions["ask"]>;
  const node = createAnalyzeJdNode(llm, { ask }, {
    read: async () => null,
    write: async () => { writes++; },
  });
  await assert.rejects(node({ jdText: "Backend engineer" }), /Model unavailable/);
  assert.equal(writes, 0);
});
