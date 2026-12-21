// Runs in its own file so the app's "is the source field ready?" memory starts fresh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSubmission } from "../components/orders/api.js";

test("tags stay on the order when its hidden source field can't be searched", async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const { query } = JSON.parse(init.body);
    sent.push(query);
    const data = query.includes("metafieldDefinition(")
      ? { metafieldDefinition: { id: "def-1", capabilities: { adminFilterable: { enabled: false } } } }
      : { draftOrder: { id: "D2", tags: ["source:Phone", "submission-x"], order: { id: "O2", name: "#1002" } } };
    return new Response(JSON.stringify({ data }));
  };

  assert.deepEqual(await checkSubmission({ submissionId: "x", draftId: "D2" }), { id: "O2", name: "#1002" });
  assert.equal(sent.some((q) => /metafieldsSet|tagsRemove/.test(q)), false, "the order keeps its tags, so the list still finds it");
});
