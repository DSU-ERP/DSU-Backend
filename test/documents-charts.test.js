import test from "node:test";
import assert from "node:assert/strict";
import { batchLabel, renderDocument } from "../src/modules/documents/render.js";
import { readPlan } from "../src/modules/documents/ai.js";
import { fitLayout } from "../src/modules/documents/service.js";

test("the cover names the batches a document covers", () => {
  assert.equal(batchLabel(["2026"]), "2026");
  assert.equal(batchLabel(["2024", "2022", "2023", "2026", "2025", "2022"]), "2022 – 2026");
  assert.equal(batchLabel(["2022", "2024"]), "2022, 2024");
  assert.equal(batchLabel(["x", "1999"]), null);
  assert.equal(batchLabel(undefined), null);
});

test("the planner may ask for bar, stacked, line and pie charts and names its batches", () => {
  const section = (display, values) => ({ title: "S", sql: "SELECT batch AS year, count(*) AS students FROM students GROUP BY batch", display, label_column: "year", value_columns: values });
  const plan = readPlan({
    title: "Five years", subtitle: null, batches: ["2022", "2026", "bad", "2026"],
    sections: [section("line", ["students"]), section("pie", ["students", "other"]), section("donut", ["students"])],
  });
  assert.deepEqual(plan.batches, ["2022", "2026"]);
  assert.deepEqual(plan.sections[0].chart, { type: "line", label: "year", values: ["students"] });
  assert.deepEqual(plan.sections[1].chart, { type: "pie", label: "year", values: ["students"] }, "a pie keeps one measure");
  assert.equal(plan.sections[2].chart, undefined, "unknown chart types become plain tables");
});

test("a pie is kept only for one non-negative measure over at most 10 rows", () => {
  const columns = [{ key: "branch", type: "text" }, { key: "offers", type: "int" }];
  const pie = { kind: "table", chart: { type: "pie", label: "branch", values: ["offers"] } };
  const rows = (n, v = 5) => Array.from({ length: n }, (_, i) => ({ branch: `B${i}`, offers: v }));
  assert.ok(fitLayout(pie, rows(6), columns).chart);
  assert.equal(fitLayout(pie, rows(11), columns).chart, null);
  assert.equal(fitLayout(pie, [{ branch: "A", offers: 3 }, { branch: "B", offers: -1 }], columns).chart, null);
});

test("every chart type renders a PDF with the template cover", async () => {
  const c = (key, label, type = "text") => ({ key, label, type });
  const rows = ["2022", "2023", "2024"].map((year, i) => ({ year, offers: 10 + i, placed: 5 + i }));
  const sections = ["bar", "stacked", "line", "pie"].map((type) => ({
    title: type, kind: "table", columns: [c("year", "Year"), c("offers", "Offers", "int"), c("placed", "Placed", "int")], rows,
    chart: { type, label: "year", values: type === "pie" ? ["offers"] : ["offers", "placed"] },
  }));
  const { bytes } = await renderDocument({ title: "T", batches: ["2022", "2023", "2024"], generatedAt: "2026-12-16T00:00:00Z", sections }, "pdf");
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  assert.ok(bytes.length > 50000, "fonts, logo and campus photo are embedded");
});
