// A human check is a short page. A real page that loads the same scripts is not.
const SHORT_TEXT = 1_000;

/** Signs of bot protection that the reader finds in a page. */
export interface Protection {
  /** Bot protection products that put a check into the page. */
  vendors: string[];
  /** True if the page shows a CAPTCHA widget. */
  captcha: boolean;
  /** Form fields outside the CAPTCHA. A sign-up form has them, a check page does not. */
  fields: number;
}

export const NO_PROTECTION: Protection = { vendors: [], captcha: false, fields: 0 };

export interface PageFacts {
  status: number;
  title: string;
  /** Start of the content. */
  text: string;
  /** Characters of visible text in the page. -1 if the result is not a web page. */
  textLength: number;
  protection: Protection;
}

// Words of a page that asks the visitor to prove that they are human.
const HUMAN_CHECK = new RegExp(
  [
    "prove (that )?(you are|you're|your) (a )?human",
    "(verify|confirm)(ing)? (that )?(you are|you're) (a |not a )?(human|robot|bot)",
    "(are you|you are) (a )?(robot|human)\\b",
    "robot or human",
    "not a (robot|bot)\\b",
    "human verification",
    "unusual traffic",
    "automated (queries|requests|traffic|access)",
    "complete the (following |security )?(challenge|check|captcha)",
    "checking (your browser|if the site connection is secure)",
    "security verification",
    "pardon our interruption",
    "press (and|&) hold",
    "\\bbots use\\b",
    "robot olmadığınızı",
    "insan olduğunuzu",
    "güvenlik doğrulaması",
  ].join("|"),
  "i"
);

// Akamai puts a reference number of this form on the page that refuses a request.
const AKAMAI_REFERENCE = /Reference\s*#\s*\d+\.[0-9a-f]+\.\d+\.[0-9a-f]+/i;

/**
 * Says why the result is not the page that was asked for, if the site blocked the read.
 * Returns null for a page that looks like content. A wrong "blocked" hides a real page
 * behind an error, so each rule needs a short page and a clear sign.
 */
export function blockReason(page: PageFacts): string | null {
  if (page.status === 429) return "the site got too many requests and refused this one.";
  if (page.textLength < 0 || page.textLength >= SHORT_TEXT) return null;

  const check = "the site showed a human check in place of the page";
  const [vendor] = page.protection.vendors;
  if (vendor) return `${check} (${vendor}).`;
  const words = `${page.title}\n${page.text}`;
  if (AKAMAI_REFERENCE.test(words)) return "the site refused this browser (Akamai).";
  if (HUMAN_CHECK.test(words)) return `${check}.`;
  if (page.protection.captcha && page.protection.fields === 0) return `${check} (CAPTCHA).`;
  return null;
}
