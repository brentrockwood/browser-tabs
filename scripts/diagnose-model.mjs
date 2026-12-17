#!/usr/bin/env node
// One-off diagnostic: makes the same tool-free Pi call as service/pi-model.mjs
// and prints the provider's real stop reason and error, which the service
// deliberately hides. Sends only the fixed test prompt below.
// Usage: node scripts/diagnose-model.mjs [provider/model] [--plan]
// --plan sends the real organization prompt with the synthetic
// realistic-large-window fixture and shows the raw, unparsed reply.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ORGANIZATION_SYSTEM_PROMPT, organizationInput } from "../service/organization-planner.mjs";
import { ModelRuntime, SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";

const args = process.argv.slice(2);
const planMode = args.includes("--plan");
const preferred = args.find((arg) => !arg.startsWith("--")) ?? process.env.BROWSER_TABS_AGENT_MODEL ?? "openai/gpt-6-luna";
const directory = getAgentDir();
const settings = await SettingsManager.create(process.cwd(), directory, { projectTrusted: false });
console.log("settings errors:", settings.drainErrors());
const runtime = await ModelRuntime.create({
  authPath: join(directory, "auth.json"),
  modelsPath: join(directory, "models.json"),
  modelsStorePath: join(directory, "models-store.json"),
  allowModelNetwork: false,
});
console.log("runtime error:", runtime.getError() ?? null);
const available = await runtime.getAvailable();
const model = available.find((entry) => `${entry.provider}/${entry.id}` === preferred);
if (!model) {
  console.log(`${preferred} is NOT available. Providers with usable auth:`, [...new Set(available.map((entry) => entry.provider))]);
  process.exit(1);
}
console.log("selected:", preferred);
let systemPrompt = "Reply with exactly one JSON object.";
let content = 'Return {"ok":true}';
if (planMode) {
  const fixture = JSON.parse(await readFile(new URL("../test/fixtures/organization/realistic-large-window.json", import.meta.url), "utf8"));
  systemPrompt = ORGANIZATION_SYSTEM_PROMPT;
  content = JSON.stringify(organizationInput(fixture.snapshot, fixture.preferences));
}
try {
  const response = await runtime.completeSimple(model, {
    systemPrompt,
    messages: [{ role: "user", content, timestamp: Date.now() }],
    tools: [],
  }, { toolChoice: "none", transport: "sse", maxRetries: 0 });
  console.log("stopReason:", response?.stopReason);
  console.log("rawStopReason:", response?.rawStopReason ?? null);
  console.log("errorMessage:", response?.errorMessage ?? null);
  console.log("content types:", Array.isArray(response?.content) ? response.content.map((part) => part.type) : response?.content);
  const text = Array.isArray(response?.content) ? response.content.filter((part) => part.type === "text").map((part) => part.text).join("") : "";
  console.log("text length:", text.length);
  console.log("text start:", JSON.stringify(text.slice(0, 300)));
  console.log("text end:", JSON.stringify(text.slice(-200)));
  try { JSON.parse(text); console.log("JSON.parse: ok"); } catch (error) { console.log("JSON.parse FAILED:", error.message); }
} catch (error) {
  console.log("completeSimple threw:", error?.message ?? error);
}
