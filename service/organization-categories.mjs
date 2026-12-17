import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { MAX_GROUP_TITLE_LENGTH, TAB_GROUP_COLORS } from "../extension/protocol.js";

// The label for "leave this tab ungrouped". Never a valid category name.
export const NO_CATEGORY = "none";

// Fixed names and colours make groups findable run after run. Job and Crafts
// share cyan because they normally live in different windows (day-to-day
// versus creative workspace); Chrome offers only nine colours.
export const DEFAULT_CATEGORIES = Object.freeze([
  { name: "Lab", color: "grey", description: "Homelab dashboards and admin consoles, the library, the todo board, infrastructure maintenance." },
  { name: "Dev", color: "blue", description: "Developer tools, software documentation and code repositories, including agent and coding-assistant tooling such as Pi and Claude Code." },
  { name: "AI", color: "purple", description: "Everything else about AI that is read rather than run: research, safety, models, news, commentary." },
  { name: "Job", color: "cyan", description: "Career, LinkedIn, job listings, company lookups." },
  { name: "Shopping", color: "yellow", description: "Any product listing or store page, whatever the product. Shopping wins over the product's topic." },
  { name: "Reading", color: "green", description: "News, articles, essays and Wikipedia that fit no more specific category." },
  { name: "3D Models", color: "orange", description: "Printable model sites and model searches: Printables, Thingiverse, Yeggi, MakerWorld, Gridfinity." },
  { name: "CAD & Printing", color: "red", description: "CAD (Onshape), slicers, Bambu and Klipper documentation, 3D printer troubleshooting." },
  { name: "Electronics", color: "pink", description: "Microcontrollers, Raspberry Pi, smart-home devices and firmware (not dashboards), general electronics." },
  { name: "Crafts", color: "cyan", description: "Cricut, shadow boxes, watercolour, laser cutters, drafting tools." },
].map(Object.freeze));

// Host rules settle tabs without inference. A key is a host suffix, optionally
// followed by a path prefix; the longest matching key wins, so
// "store.bambulab.com" beats "bambulab.com". A value is a category name or
// NO_CATEGORY (daily apps that should stay ungrouped).
export const DEFAULT_HOST_RULES = Object.freeze({
  "mail.google.com": NO_CATEGORY, "calendar.google.com": NO_CATEGORY,
  "outlook.live.com": NO_CATEGORY, "outlook.office.com": NO_CATEGORY,

  "dash.cloudflare.com": "Lab", "login.tailscale.com": "Lab",

  "github.com": "Dev", "gitlab.com": "Dev", "stackoverflow.com": "Dev", "developer.mozilla.org": "Dev",
  "npmjs.com": "Dev", "pypi.org": "Dev", "docs.docker.com": "Dev", "hub.docker.com": "Dev",
  "code.claude.com": "Dev", "docs.anthropic.com": "Dev", "docs.claude.com": "Dev", "platform.openai.com": "Dev",

  "arxiv.org": "AI", "lesswrong.com": "AI", "alignmentforum.org": "AI", "metr.org": "AI",
  "intelligence.org": "AI", "aisi.gov.uk": "AI", "huggingface.co": "AI", "anthropic.com": "AI",
  "openai.com": "AI", "deepmind.google": "AI",

  "linkedin.com": "Job", "indeed.com": "Job", "ca.indeed.com": "Job", "glassdoor.com": "Job", "glassdoor.ca": "Job",
  "boards.greenhouse.io": "Job", "job-boards.greenhouse.io": "Job", "jobs.lever.co": "Job",
  "jobs.ashbyhq.com": "Job", "apply.workable.com": "Job",

  "amazon.com": "Shopping", "amazon.ca": "Shopping", "ebay.com": "Shopping", "ebay.ca": "Shopping",
  "aliexpress.com": "Shopping", "etsy.com": "Shopping", "newegg.com": "Shopping", "newegg.ca": "Shopping",
  "bestbuy.com": "Shopping", "bestbuy.ca": "Shopping", "canadacomputers.com": "Shopping",
  "memoryexpress.com": "Shopping", "kijiji.ca": "Shopping", "digikey.com": "Shopping", "digikey.ca": "Shopping",
  "mouser.com": "Shopping", "mouser.ca": "Shopping", "adafruit.com": "Shopping", "sparkfun.com": "Shopping",
  "store.bambulab.com": "Shopping", "ca.store.bambulab.com": "Shopping", "us.store.bambulab.com": "Shopping",

  "news.google.com": "Reading", "wikipedia.org": "Reading",

  "printables.com": "3D Models", "thingiverse.com": "3D Models", "yeggi.com": "3D Models",
  "makerworld.com": "3D Models", "gridfinity.xyz": "3D Models", "thangs.com": "3D Models", "cults3d.com": "3D Models",

  "onshape.com": "CAD & Printing", "bambulab.com": "CAD & Printing", "klipper3d.org": "CAD & Printing",
  "docs.mainsail.xyz": "CAD & Printing", "docs.fluidd.xyz": "CAD & Printing", "help.prusa3d.com": "CAD & Printing",

  "espressif.com": "Electronics", "arduino.cc": "Electronics", "raspberrypi.com": "Electronics",
  "randomnerdtutorials.com": "Electronics", "learn.adafruit.com": "Electronics", "learn.sparkfun.com": "Electronics",
  "kno.wled.ge": "Electronics", "tasmota.github.io": "Electronics", "esphome.io": "Electronics",
  "home-assistant.io": "Electronics", "platformio.org": "Electronics",

  "cricut.com": "Crafts", "glowforge.com": "Crafts", "lightburnsoftware.com": "Crafts", "xtool.com": "Crafts",
});

// Hosts that are only reachable on the home network are homelab tools.
const LOCAL_SUFFIXES = [".lab", ".local", ".lan", ".home.arpa", ".internal", ".ts.net"];
function isLocalHost(host) {
  if (host === "localhost" || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  const ipv4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

function invalid(message) {
  return new Error(`Invalid category configuration: ${message}`);
}

// Throws on a bad configuration rather than guessing; the defaults never fail.
export function createCategoryConfig({ categories = DEFAULT_CATEGORIES, hostRules = DEFAULT_HOST_RULES, localHostCategory = "Lab" } = {}) {
  if (!Array.isArray(categories) || categories.length === 0 || categories.length > 50) throw invalid("categories must be a list of 1–50 entries");
  const names = new Set();
  const cleaned = categories.map((category) => {
    const { name, color, description } = category ?? {};
    if (typeof name !== "string" || !name.trim() || name.length > MAX_GROUP_TITLE_LENGTH || /[\u0000-\u001f\u007f-\u009f]/.test(name)) throw invalid("each category needs a plain-text name");
    if (name.trim().toLowerCase() === NO_CATEGORY) throw invalid(`"${NO_CATEGORY}" is reserved`);
    if (names.has(name.trim().toLowerCase())) throw invalid(`duplicate category ${name}`);
    names.add(name.trim().toLowerCase());
    if (!TAB_GROUP_COLORS.includes(color)) throw invalid(`category ${name} has an unknown colour`);
    if (typeof description !== "string" || description.length > 500) throw invalid(`category ${name} needs a description of at most 500 characters`);
    return Object.freeze({ name: name.trim(), color, description });
  });
  const byName = new Map(cleaned.map((category) => [category.name, category]));
  const known = (label) => label === NO_CATEGORY || byName.has(label);
  if (hostRules === null || typeof hostRules !== "object" || Array.isArray(hostRules)) throw invalid("hostRules must be an object");
  // Custom categories with default rules keep only the rules that still apply.
  const entries = Object.entries(hostRules).filter(([, label]) => hostRules !== DEFAULT_HOST_RULES || known(label));
  const rules = entries.map(([key, label]) => {
    if (!known(label)) throw invalid(`host rule ${key} names unknown category ${label}`);
    const slash = key.indexOf("/");
    const host = (slash === -1 ? key : key.slice(0, slash)).toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(host)) throw invalid(`host rule ${key} is not a host`);
    return { host, path: slash === -1 ? "" : key.slice(slash), label, weight: key.length };
  }).sort((a, b) => b.weight - a.weight);
  if (localHostCategory === "Lab" && !byName.has("Lab")) localHostCategory = null;
  if (localHostCategory !== null && !known(localHostCategory)) throw invalid(`localHostCategory names unknown category ${localHostCategory}`);

  // Changing any category name or description invalidates cached labels.
  const fingerprint = createHash("sha256").update(JSON.stringify(cleaned.map(({ name, description }) => [name, description]))).digest("hex").slice(0, 16);

  function ruleFor(rawUrl) {
    let url;
    try { url = new URL(rawUrl); } catch { return null; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    for (const rule of rules) {
      if ((host === rule.host || host.endsWith(`.${rule.host}`)) && url.pathname.startsWith(rule.path)) return rule.label;
    }
    if (localHostCategory !== null && isLocalHost(host)) return localHostCategory;
    return null;
  }

  return Object.freeze({ categories: cleaned, byName, fingerprint, ruleFor, isLabel: known });
}

// Optional user overrides in <dataDir>/categories.json. Any field left out
// keeps its default; a malformed file stops the service rather than silently
// falling back.
export async function loadCategoryConfig(dataDir) {
  let text;
  try {
    text = await readFile(join(dataDir, "categories.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return createCategoryConfig();
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw invalid("categories.json is not valid JSON"); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid("categories.json must be an object");
  const extra = Object.keys(parsed).filter((key) => !["categories", "hostRules", "localHostCategory"].includes(key));
  if (extra.length) throw invalid(`unknown key ${extra[0]}`);
  return createCategoryConfig(parsed);
}
