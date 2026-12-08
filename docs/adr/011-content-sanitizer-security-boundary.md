# ADR 011: Content Sanitizer Security Boundary

## Status

Accepted (amended: the boundary covers the message body, not the header block)

## Context

The email processing pipeline has two Lambda execution contexts:

1. **Processor Lambda** (`src/processor/`) — runs with full IAM permissions: S3 read/write, DynamoDB read/write, SQS send, Bedrock invoke, Lambda invoke, SES send, and more. It orchestrates the entire signal lifecycle.

2. **Content Sanitizer Lambda** (`src/isolated/`) — runs with only `logs:CreateLogStream` and `logs:PutLogEvents` IAM permissions. It receives raw MIME bytes via a presigned GET URL, parses the email, uploads attachments via presigned POST URLs, and returns structured data in its response payload.

Every byte of an inbound email is sender-controlled, and nothing we do can stop a sender from sending malicious bytes. The sanitizer does not exist to keep malicious bytes out of the system — they arrive regardless, are stored in S3, and are read by every component that handles the message.

What the sanitizer exists to contain is the **decoding of the message body**: MIME part trees, transfer encodings, HTML, images, and archives. That work runs large, complex parsers (DOM construction, image decoders, decompression) over sender-controlled input, which exposes the execution context to parser bugs, memory corruption, zip bombs, and other exploits. If a vulnerability in one of those libraries leads to code execution, the blast radius depends entirely on what IAM permissions are available.

The header block is different. Headers are short `Name: value` lines terminated by the first empty line; reading one (e.g. the topmost `Return-Path`) is a bounded line scan with no decoder, DOM, or decompression behind it. Header *values* are still sender-controlled data and are never trusted for authentication or authorization decisions — but reading them is not the exploit surface this boundary contains.

## Decision

All decoding of the message **body** (MIME parts, transfer encodings, HTML, images, archives) MUST happen in the isolated content sanitizer Lambda (`src/isolated/`). The processor Lambda MUST NOT import or use body-decoding libraries directly.

Reading individual header lines from the raw header block MAY happen outside the sanitizer, provided it does not use a body-decoding library and stops at the end of the header block.

### What stays in `src/isolated/`

- MIME parsing (`mailparser`) — it decodes the full part tree, not just headers
- HTML sanitization (`dompurify`, `happy-dom`)
- Image decoding (`pngjs`, `jpeg-js`)
- QR code scanning (`jsqr`)
- ZIP extraction and PKPass parsing (`jszip`)
- Any future library that decodes untrusted message body content

### What may run outside `src/isolated/`

- Line scans of the raw header block (up to the first empty line) that read a single header value without a body-decoding library
- Structured metadata delivered by the receiving platform rather than parsed from the message (e.g. SES `mail.source`, receipt verdicts)

### What stays in `src/processor/`

- Orchestration (DynamoDB, S3, SQS, Bedrock, Lambda invoke)
- Structured data from the sanitizer response (already-parsed fields like `from`, `subject`, `assets[]`)
- Business logic (classification, arc matching, rules, side effects)

### How data crosses the boundary

The processor invokes the content sanitizer Lambda via `InvokeCommand`. The sanitizer returns a structured JSON response containing parsed email fields and extracted assets. The processor consumes this response — it never decodes MIME parts, image pixels, or ZIP contents.

```
Processor                          Content Sanitizer (isolated)
────────                          ──────────────────────────────
presigned GET URL ──────────────►  fetch raw MIME
presigned POST URL ─────────────►  upload attachments to S3
                                   parse MIME (mailparser)
                                   sanitize HTML (dompurify)
                                   decode images (pngjs, jpeg-js)
                                   scan QR codes (jsqr)
                                   parse PKPass ZIPs (jszip)
                  ◄────────────── { parsed, assets[] }
```

### Enforcement

1. **CLAUDE.md rule** — instructs AI assistants to keep body decoding in `src/isolated/`.
2. **ESLint `no-restricted-imports`** — bans body-decoding libraries from `src/processor/`.
3. **Unit test** — uses `acorn` to parse all `src/processor/**/*.ts` files and fails if any import a banned library.
4. **IAM permissions** — the content sanitizer Lambda role in `deploy/compute.tf` grants only CloudWatch Logs access. Even if a parser exploit achieves code execution, it cannot reach S3, DynamoDB, or any other AWS service.

## Consequences

- New body-extraction features (e.g., BCBP decoding, calendar attachment parsing) must be added to `src/isolated/` and their results returned in the sanitizer response.
- The processor cannot lazily fetch and decode attachment bytes from S3 — it must request any needed extraction from the sanitizer upfront.
- A single header value needed before the sanitizer runs (e.g. `Return-Path` when an exchange does not report the envelope sender) can be read with a header-block line scan where it is needed, without a sanitizer round-trip.
- The sanitizer Lambda's memory and timeout limits bound how much content can be processed per email. This is an acceptable tradeoff for security isolation.
