import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import type { Result } from "neverthrow";
import { ok, err } from "neverthrow";
import type { Workflow, WorkflowData, SignalAction, AmbiguousDateFormat } from "../types/index.js";
import { WORKFLOWS } from "../types/index.js";
import type { Logger } from "../logger.js";
import { buildSystemPrompt, buildUserMessage, redactUrls } from "./prompt-builder.js";
import { CLASSIFIER_WORKFLOW_REGISTRY } from "../types/workflow-registry.js";
import { SPAM_TAGS } from "./tags.js";
import { coerceWorkflowData } from "./coerce-workflow-data.js";

export const CLASSIFICATION_MODEL_ID = "qwen.qwen3-32b-v1:0";

// Bedrock Guardrail — observe-only prompt injection + content detection.
// Values come from `tofu output` after applying email-catcher/infrastructure.
export const GUARDRAIL_ID = "PLACEHOLDER";
export const GUARDRAIL_VERSION = "PLACEHOLDER";

export type ClassificationError = { kind: "classification_error"; cause: unknown; rawText?: string };
export const classificationError = (cause: unknown, rawText?: string): ClassificationError => ({ kind: "classification_error", cause, ...(rawText !== undefined ? { rawText } : {}) });

export interface ClassificationInput {
  from: string;
  to: string[];
  subject: string;
  body: string;
  receivedAt: string;
  headers: Record<string, string>;
  allowedLabels: string[];
  labelInstructions: Record<string, string>;
  extractedLinks?: Array<{ url: string; text: string | null }>;
  signalId?: string;
  accountId?: string;
  accountTimezone?: string;
  ambiguousDateFormat?: AmbiguousDateFormat;
}

/**
 * Classifier output shape.
 *
 * IMPORTANT: When adding or changing fields here, you MUST also update the live
 * Bedrock integration tests in `llm-tests/classify.spec.ts`. Those tests call the
 * real model and verify each field is returned correctly. Without them, mock-only
 * tests can pass while production silently drops data (see: the `actions` bug of
 * July 2026 where a missing field in mocks hid a runtime crash for weeks).
 */
export interface ClassificationOutput {
  workflow: Workflow;
  workflowData: WorkflowData;
  tags: string[];
  summary: string;
  labels: string[];
  actions: SignalAction[];
  /**
   * Who is really behind the email (the hosting group, publication, store, company) — never the
   * platform that delivered it. Drives thread-matching identity: it leads the embed text in place
   * of the sender domain and vetoes similarity matches between different organizations sending
   * through the same platform (e.g. two Meetup groups). Absent for person-to-person email.
   */
  senderOrganizationName?: string;
  language?: string;
  locale?: string;
}

interface RawClassificationResponse {
  workflow: string;
  workflowData: Record<string, unknown>;
  tags?: string[];
  spamScore?: unknown;
  summary: string;
  labels: string[];
  actions?: unknown[];
  senderOrganizationName?: unknown;
  language?: string;
  locale?: string;
}

// Bedrock Guardrail trace types (when trace: "ENABLED" is set on InvokeModel)
interface GuardrailFilter {
  type: string;
  confidence: string;
  action: string;
}

interface GuardrailAssessment {
  contentPolicy?: { filters?: GuardrailFilter[] };
}

interface GuardrailTrace {
  guardrail?: {
    inputAssessment?: Record<string, GuardrailAssessment>;
    outputAssessment?: Record<string, GuardrailAssessment>;
  };
}

interface BedrockResponseWithTrace {
  choices: Array<{ message: { content: string }; finish_reason?: string }>;
  "amazon-bedrock-guardrailAction"?: string;
  "amazon-bedrock-trace"?: GuardrailTrace;
}

const MAX_SENDER_ORGANIZATION_NAME_LENGTH = 200;

/** Used when the model output cannot be parsed (guardrail block, truncation) — never a hard failure for the pipeline. */
const UNSPECIFIED_FALLBACK: ClassificationOutput = { workflow: "unspecified", workflowData: { workflow: "unspecified" }, tags: [], summary: "", labels: [], actions: [] };

export class SignalClassifier {
  private readonly client: BedrockRuntimeClient;
  private readonly logger: Logger;

  constructor(client: BedrockRuntimeClient, logger: Logger) {
    this.client = client;
    this.logger = logger;
  }

  async classify(input: ClassificationInput): Promise<Result<ClassificationOutput, ClassificationError>> {
    const systemPrompt = buildSystemPrompt(CLASSIFIER_WORKFLOW_REGISTRY.filter(w => w.classifierAssignable !== false));
    const userMessage = buildUserMessage(input);
    const requestBody = {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
      max_tokens: 2048,
      temperature: 0.1,
      // Disable thinking mode — we want direct JSON output, not reasoning tokens
      enable_thinking: false,
    };

    let response;
    try {
      response = await this.client.send(
        new InvokeModelCommand({
          modelId: CLASSIFICATION_MODEL_ID,
          contentType: "application/json",
          accept: "application/json",
          body: new TextEncoder().encode(JSON.stringify(requestBody)),
          // TODO: Re-enable once guardrail is deployed in email-catcher/infrastructure
          // guardrailIdentifier: GUARDRAIL_ID,
          // guardrailVersion: GUARDRAIL_VERSION,
          // trace: "ENABLED",
        }),
      );
    } catch (e) {
      this.logger.error(`Classifier Bedrock request failed: ${e instanceof Error ? e.message : e}`, { code: "classifier.bedrock_error", input, error: e });
      return err(classificationError(e));
    }

    const responseBody = new TextDecoder().decode(response.body);

    // Parse outer Bedrock response
    let result: BedrockResponseWithTrace;
    try {
      result = JSON.parse(responseBody) as BedrockResponseWithTrace;
    } catch (e) {
      this.logger.error(`Classifier received invalid JSON from Bedrock response envelope: ${e instanceof Error ? e.message : e}`, { code: "classifier.parse_failed", input, rawResponse: responseBody, error: e });
      return err(classificationError(e, responseBody));
    }

    // Handle guardrail trace — observe only, never blocks classification
    this.handleGuardrailTrace(result, input.signalId, input.accountId);

    const text = result.choices?.[0]?.message?.content ?? "";

    // The model ran out of output tokens mid-response — the JSON is truncated by construction,
    // so attempting to parse it would only ever produce a confusing "Unterminated string"/
    // "Unexpected end of JSON input" error. Detect it up front from finish_reason and skip
    // straight to the same workflow:unspecified fallback the caller already applies to any
    // classification error — there is nothing a retry or a parser tweak can recover here.
    if (result.choices?.[0]?.finish_reason === "length") {
      this.logger.error(
        `Classifier output truncated by max_tokens (${requestBody.max_tokens}) before the model finished its JSON — falling back to workflow:unspecified.`,
        {
          code: "classifier.output_truncated",
          input,
          rawResponse: text,
          rawResponseLength: text.length,
          maxTokens: requestBody.max_tokens,
          finishReason: result.choices[0]!.finish_reason,
          signalId: input.signalId,
          accountId: input.accountId,
        },
      );
      return ok(UNSPECIFIED_FALLBACK);
    }

    // Parse classifier JSON output — strip markdown fences if model wraps output
    let jsonText = text.replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/i, "").trim();
    // Sanitize bare <UNSPECIFIED> sentinels that break JSON (LLM outputs them for non-string fields)
    jsonText = jsonText.replace(/<UNSPECIFIED>/g, "null").replace(/"<UNSPECIFIED>"/gi, "null");
    let raw: RawClassificationResponse;
    try {
      raw = JSON.parse(jsonText) as RawClassificationResponse;
    } catch (e) {
      this.logger.error(`Classifier received invalid JSON from model output: ${e instanceof Error ? e.message : e}`, { code: "classifier.parse_failed", input, rawResponse: text, error: e });
      return err(classificationError(e, text));
    }

    // Normalize sentinel workflow names to "unspecified"
    if (isUnspecifiedSentinel(raw.workflow)) {
      this.logger.info("Classifier returned sentinel workflow name — normalizing to unspecified.", {
        code: "classifier.sentinel_workflow",
        originalWorkflow: raw.workflow,
        signalId: input.signalId,
        accountId: input.accountId,
      });
      raw.workflow = "unspecified";
    }

    // Validate workflow ∈ WORKFLOWS, tolerating a singular/plural mismatch (e.g. "event" vs "events")
    if (!WORKFLOWS.includes(raw.workflow as Workflow)) {
      const matched = matchWorkflowLoosely(raw.workflow);
      if (matched) {
        this.logger.info(`Classifier returned workflow [${raw.workflow}] — normalizing to [${matched}].`, {
          code: "classifier.workflow_pluralization_mismatch",
          originalWorkflow: raw.workflow,
          signalId: input.signalId,
          accountId: input.accountId,
        });
        raw.workflow = matched;
      } else {
        this.logger.error(`Classifier returned unknown workflow [${raw.workflow}].`, { code: "classifier.invalid_workflow", input, rawResponse: jsonText, workflow: raw.workflow });
        return err(classificationError(`Unknown workflow: ${raw.workflow}`, jsonText));
      }
    }

    // Validate and filter tags to recognized vocabulary
    const TAG_FORMAT = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
    const rawTags = Array.isArray(raw.tags) ? raw.tags : [];
    const isKnownTag = (t: unknown): boolean => (SPAM_TAGS as readonly string[]).includes(t as string);
    const workflowLabel = [raw.workflow, raw.workflowData?.noticeType].filter((v) => typeof v === "string").join("/");
    const validTags: string[] = [];
    for (const tag of rawTags) {
      if (typeof tag !== "string") continue;
      if (!TAG_FORMAT.test(tag) || tag.length < 2 || tag.length > 40) continue;
      // Unknown tags are kept — SPAM_TAGS is the promoted vocabulary, not an allowlist.
      validTags.push(tag);
      if (!isKnownTag(tag)) {
        this.logger.warn(`Classifier returned tag [${tag}] not in SPAM_TAGS — kept (workflow: ${workflowLabel}).`, {
          code: "classifier.unknown_tag",
          unknownTag: tag,
          signalId: input.signalId,
          accountId: input.accountId,
          input,
          rawResponse: jsonText,
        });
      }
    }
    const tags = validTags.slice(0, 10);

    // Filter labels to subset of allowedLabels
    const labels = Array.isArray(raw.labels)
      ? raw.labels.filter((l) => input.allowedLabels.includes(l))
      : [];

    const workflowData = { ...raw.workflowData } as Record<string, unknown>;

    // Strip sentinel/placeholder values — LLM sometimes outputs these instead of omitting.
    // Runs before the URL check so an absent URL is not reported as an invalid one.
    for (const [key, value] of Object.entries(workflowData)) {
      if (typeof value === "string" && isUnspecifiedSentinel(value)) {
        workflowData[key] = null;
      }
    }

    // Sanitize URL fields in workflowData — nullify non-URL values (skip [link-N] references for later resolution).
    // A field is a URL field iff its name ends in "Url" (e.g. actionUrl, ticketUrl, eventUrl). This is derived
    // from the field name at runtime — no hardcoded allowlist to keep in sync with the workflow registry.
    const LINK_REF_PATTERN = /^\[link-\d+\]$/;
    for (const [field, value] of Object.entries(workflowData)) {
      if (!isUrlFieldName(field) || typeof value !== "string") continue;
      if (!isValidUrl(value) && !LINK_REF_PATTERN.test(value)) {
        workflowData[field] = null;
        // mailto: links are intentionally unsupported — nullify silently, nothing to report.
        if (/^mailto:/i.test(value.trim())) continue;
        this.logger.reportToDevTeam(`Classifier returned non-URL value [${value}] for URL field [${raw.workflow}.${field}] — nullified.`, { code: "classifier.invalid_url_field", field, value, input, rawResponse: jsonText });
      }
    }

    // Build locale hints for date parsing (classifier-detected > Content-Language > html lang)
    const localeHints: string[] = [];
    if (typeof raw.locale === "string" && raw.locale.trim()) localeHints.push(raw.locale.trim());
    if (typeof raw.language === "string" && raw.language.trim()) localeHints.push(raw.language.trim());
    const contentLanguage = input.headers["content-language"] ?? input.headers["Content-Language"];
    if (typeof contentLanguage === "string" && contentLanguage.trim()) localeHints.push(contentLanguage.trim());
    const htmlLang = input.headers["x-html-lang"];
    if (typeof htmlLang === "string" && htmlLang.trim()) localeHints.push(htmlLang.trim());

    // Coerce workflowData field types (numeric → string, boolean normalization)
    const coercedWorkflowData = coerceWorkflowData(workflowData, raw.workflow, this.logger, {
      signalId: input.signalId,
      accountId: input.accountId,
      workflow: raw.workflow,
      subject: input.subject,
      input,
    }, input.receivedAt, localeHints, input.ambiguousDateFormat, input.accountTimezone);

    // Validate currency fields — must be a valid ISO 4217 code (3 uppercase letters)
    if (typeof coercedWorkflowData.currency === "string") {
      const currency = coercedWorkflowData.currency as string;
      if (!isValidCurrencyCode(currency)) {
        this.logger.reportToDevTeam(`Classifier returned invalid currency code [${currency}] for [${raw.workflow}.currency] — nullified.`, {
          code: "classifier.invalid_currency",
          value: currency,
          signalId: input.signalId,
          accountId: input.accountId,
          workflow: raw.workflow,
          subject: input.subject,
          workflowData: raw.workflowData,
        });
        coercedWorkflowData.currency = null;
      } else {
        coercedWorkflowData.currency = currency.trim().toUpperCase();
      }
    }

    this.logger.info("Classifier workflowData coercion complete.", {
      code: "classifier.coercion_result",
      signalId: input.signalId,
      accountId: input.accountId,
      workflow: raw.workflow,
      rawWorkflowData: raw.workflowData,
      coercedWorkflowData,
    });

    // Extract and validate actions
    const actions: SignalAction[] = [];
    if (Array.isArray(raw.actions)) {
      for (const entry of raw.actions) {
        if (typeof entry !== "object" || entry === null) continue;
        const candidate = entry as Record<string, unknown>;
        if (typeof candidate.url !== "string") continue;
        const text = typeof candidate.text === "string" && candidate.text !== candidate.url ? candidate.text : null;
        actions.push({ url: candidate.url, text });
      }
    }

    // Resolve [link-N] references back to real URLs
    const { linkIndex } = redactUrls(input.body, input.extractedLinks ?? []);
    const linkMap = new Map(linkIndex.map((l) => [l.placeholder, l.url]));

    // Resolve/strip every [link-N] token anywhere in workflowData — any field (URL-named or not),
    // any nesting depth. The model may emit a [link-N] into any field it decides is a URL, so this
    // single recursive pass is the sole resolver: it guarantees no raw [link-N] artifact reaches
    // the UI regardless of field name or nesting.
    resolveLinkTokensDeep(coercedWorkflowData, linkMap);

    // Resolve [link-N] references in actions
    for (const action of actions) {
      const resolved = linkMap.get(action.url);
      if (resolved) {
        action.url = resolved;
      }
    }

    // Filter actions to valid URLs only (after resolution)
    const validActions = actions.filter((a) => isValidUrl(a.url));

    const language = typeof raw.language === "string" && raw.language.trim() ? raw.language.trim() : undefined;
    const locale = typeof raw.locale === "string" && raw.locale.trim() ? raw.locale.trim() : undefined;
    const senderOrganizationName = typeof raw.senderOrganizationName === "string" && raw.senderOrganizationName.trim() && !isUnspecifiedSentinel(raw.senderOrganizationName)
      ? raw.senderOrganizationName.trim().slice(0, MAX_SENDER_ORGANIZATION_NAME_LENGTH)
      : undefined;

    return ok({
      workflow: raw.workflow as Workflow,
      workflowData: coercedWorkflowData as unknown as WorkflowData,
      tags,
      summary: raw.summary,
      labels,
      actions: validActions,
      ...(senderOrganizationName ? { senderOrganizationName } : {}),
      ...(language ? { language } : {}),
      ...(locale ? { locale } : {}),
    });
  }

  private handleGuardrailTrace(response: BedrockResponseWithTrace, signalId?: string, accountId?: string): void {
    const trace = response["amazon-bedrock-trace"];
    if (!trace?.guardrail) return;

    const assessments = [
      ...Object.values(trace.guardrail.inputAssessment ?? {}),
      ...Object.values(trace.guardrail.outputAssessment ?? {}),
    ];

    for (const assessment of assessments) {
      const filters = assessment.contentPolicy?.filters;
      if (!filters) continue;

      for (const filter of filters) {
        // Only log filters that actually detected something (action !== "NONE" or confidence reported)
        if (filter.confidence === "NONE") continue;

        const detectionType = filter.type === "PROMPT_ATTACK" ? "PROMPT_ATTACK" : "CONTENT_FILTER";
        this.logger.reportToDevTeam("classifier.guardrail_detection", {
          code: "classifier.guardrail_detection",
          signalId,
          accountId,
          detectionType,
          category: filter.type,
          confidence: filter.confidence,
        });
      }
    }
  }
}

// Matches every [link-N] token in a string (global, unanchored) — the model may embed a token
// inside longer text, not only as a whole field value.
const LINK_TOKEN_GLOBAL = /\[link-\d+\]/g;

/**
 * Recursively walk workflowData and resolve or strip every [link-N] token, in place.
 *
 * - A string equal to a single unresolved [link-N] becomes null (the field had no real URL).
 * - Otherwise each [link-N] occurrence is replaced with its resolved URL, and any leftover
 *   unresolved token is removed. This is a safety net independent of field names or nesting:
 *   no raw [link-N] artifact can survive to reach the UI.
 */
function resolveLinkTokensDeep(node: unknown, linkMap: Map<string, string>): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const child = node[i];
      if (typeof child === "string") {
        node[i] = resolveLinkTokensInString(child, linkMap);
      } else {
        resolveLinkTokensDeep(child, linkMap);
      }
    }
    return;
  }
  if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const child = record[key];
      if (typeof child === "string") {
        record[key] = resolveLinkTokensInString(child, linkMap);
      } else {
        resolveLinkTokensDeep(child, linkMap);
      }
    }
  }
}

/** Resolve/strip [link-N] tokens within a single string value. Returns null when the whole value was an unresolved token. */
function resolveLinkTokensInString(value: string, linkMap: Map<string, string>): string | null {
  if (!value.includes("[link-")) return value;
  // A value that is exactly one unresolved token means the field held no real URL.
  const singleToken = value.trim();
  if (/^\[link-\d+\]$/.test(singleToken) && !linkMap.has(singleToken)) return null;
  return value.replace(LINK_TOKEN_GLOBAL, (token) => linkMap.get(token) ?? "");
}

/** A workflowData field holds a URL iff its name ends in "Url" (actionUrl, ticketUrl, eventUrl, …). */
function isUrlFieldName(name: string): boolean {
  return name.endsWith("Url");
}

function isValidUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const UNSPECIFIED_PATTERNS = [
  "<unspecified>", "not specified", "not_specified", "unknown", "n/a", "na", "none",
  "unspecified", "null", "undefined", "not available", "not applicable", "—", "-", "tbd",
  "other",
];

function isUnspecifiedSentinel(value: string | null | undefined): boolean {
  if (value == null) return true;
  const lower = value.trim().toLowerCase();
  return UNSPECIFIED_PATTERNS.includes(lower);
}

// Tolerates near-miss workflow names against WORKFLOWS via substring match in either
// direction (e.g. "event" -> "events", "events_ticket" -> "events").
function matchWorkflowLoosely(value: string | null | undefined): Workflow | undefined {
  if (value == null) return undefined;
  const lower = value.trim().toLowerCase();
  if (!lower) return undefined;
  return WORKFLOWS.find(w => w.includes(lower) || lower.includes(w));
}

const ISO_4217_PATTERN = /^[A-Z]{3}$/;

function isValidCurrencyCode(value: string): boolean {
  return ISO_4217_PATTERN.test(value.trim().toUpperCase());
}
