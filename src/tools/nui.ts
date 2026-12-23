// Read and click a resource's NUI by visible text.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DEFAULTS } from "../defaults.js";
import { evaluateInNui } from "../protocol/nui.js";
import { ACTS_SAFELY, defineTool, READ_ONLY, structured, type ToolContext } from "./_shared.js";

const resourceArg = z.string().min(1).describe("Resource whose ui_page to use, e.g. 'loot-chest'");

const viewSchema = z.object({
  visible: z.boolean(),
  text: z.string(),
  clickable: z.array(z.string()),
});
const clickSchema = z.object({ clicked: z.string() });

/** Helpers shared by both page-side expressions. */
const PAGE = `
  const shown = (el) => el.checkVisibility
    ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    : el.getClientRects().length > 0;
  const label = (el) =>
    (el.innerText || el.value || el.getAttribute("aria-label") || "").trim().replace(/\\s+/g, " ");
  const clickable = () =>
    [...document.querySelectorAll("button, a, input, select, textarea, [role=button], [onclick]")].filter(shown);
`;

export function registerNuiTools(server: McpServer, { config }: ToolContext): void {
  defineTool(
    server,
    "nui_read",
    {
      title: "Read a resource's NUI",
      description:
        "Visible text and clickable labels of a resource's NUI page, over the client's local " +
        "NUI devtools. Cheaper and more exact than a screenshot. visible=false means the page " +
        `is loaded but shows no text. Text is capped at ${DEFAULTS.nuiTextMax} characters.`,
      inputSchema: { resource: resourceArg },
      outputSchema: viewSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      const view = await evaluateInNui(
        config.nuiDevtoolsUrl,
        args.resource,
        `(() => { ${PAGE}
          const text = document.body && shown(document.body) ? document.body.innerText.trim() : "";
          return {
            visible: text.length > 0,
            text: text.slice(0, ${DEFAULTS.nuiTextMax}),
            clickable: clickable().map(label).filter(Boolean).slice(0, ${DEFAULTS.nuiClickableMax}),
          };
        })()`,
      );
      return structured(viewSchema.parse(view));
    },
  );

  defineTool(
    server,
    "nui_click",
    {
      title: "Click in a resource's NUI",
      description:
        "Click a visible NUI element by its exact label (as nui_read lists it) or by CSS " +
        "selector. Fails when nothing or more than one element matches. This fires a DOM click; " +
        "use mouse_move + click when the cursor itself is under test.",
      inputSchema: {
        resource: resourceArg,
        label: z.string().min(1).optional().describe("Exact label, case-insensitive"),
        selector: z.string().min(1).optional().describe("CSS selector, instead of label"),
      },
      outputSchema: clickSchema,
      annotations: ACTS_SAFELY,
    },
    async (args) => {
      if ((args.label === undefined) === (args.selector === undefined)) {
        throw new Error("pass exactly one of label or selector");
      }
      const clicked = await evaluateInNui(
        config.nuiDevtoolsUrl,
        args.resource,
        `(() => { ${PAGE}
          const wanted = ${JSON.stringify(args.label?.toLowerCase() ?? null)};
          const selector = ${JSON.stringify(args.selector ?? null)};
          const found = selector === null
            ? clickable().filter((el) => label(el).toLowerCase() === wanted)
            : [...document.querySelectorAll(selector)].filter(shown);
          if (found.length !== 1) {
            throw new Error(found.length + " visible elements match " + (selector ?? wanted) +
              "; clickable now: " + (clickable().map(label).filter(Boolean).join(" | ") || "nothing"));
          }
          if (found[0].disabled) throw new Error("'" + label(found[0]) + "' is disabled");
          found[0].click();
          return { clicked: label(found[0]) || selector };
        })()`,
      );
      return structured(clickSchema.parse(clicked));
    },
  );
}
