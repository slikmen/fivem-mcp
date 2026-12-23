import type { ScenarioResult, StepResult } from "./runner.js";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/g, (char) => ESCAPES[char] ?? char);

function renderStep(step: StepResult): string {
  const state = step.ok ? "pass" : "fail";
  const image = step.screenshot
    ? `<a href="${escapeHtml(step.screenshot)}"><img src="${escapeHtml(step.screenshot)}" alt="Screenshot at: ${escapeHtml(step.name)}"></a>`
    : "";
  return `<li class="${state}"><details${step.ok && !image ? "" : " open"}>
<summary><b>${state.toUpperCase()}</b> ${escapeHtml(step.name)} <small>${step.phase}, ${step.durationMs} ms</small></summary>
<pre>${escapeHtml(step.detail)}</pre>${image}</details></li>`;
}

export function renderReport(results: ScenarioResult[]): string {
  const failed = results.filter(({ ok }) => !ok).length;
  const sections = results.map(
    (
      result,
    ) => `<section><h2 class="${result.ok ? "pass" : "fail"}">${result.ok ? "PASS" : "FAIL"} ${escapeHtml(result.name)}</h2>
<p>${escapeHtml(result.startedAt)}, ${(result.durationMs / 1000).toFixed(1)} s</p><ol>${result.steps.map(renderStep).join("\n")}</ol></section>`,
  );
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>FiveM QA report</title><style>
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}
.pass b,h2.pass{color:light-dark(#176639,#6fd89b)}.fail b,h2.fail{color:light-dark(#b3261e,#ff9b92)}
li{margin:.4rem 0}summary{cursor:pointer}small{opacity:.75}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:light-dark(#f3f3f3,#222);padding:.6rem;border-radius:.3rem}
img{max-width:100%;border-radius:.3rem}
</style></head><body><h1>${failed === 0 ? `All ${results.length} scenarios passed` : `${failed} of ${results.length} scenarios failed`}</h1>
${sections.join("\n")}</body></html>
`;
}
