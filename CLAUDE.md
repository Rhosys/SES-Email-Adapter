# Claude Instructions

## Todos
Never add todos to `TODO.md` (or anywhere) unless the user explicitly asks for it. When the user does ask, track them in `TODO.md` at the repo root. When adding, completing, or removing tasks, update `TODO.md` directly — do not rely solely on in-memory TodoWrite. TodoWrite may be used alongside it, but `TODO.md` is the source of truth.

## Security Boundary: Isolated Content Sanitizer

The sanitizer does NOT exist to keep malicious email bytes out of the system — every byte is sender-controlled and arrives regardless. It exists to contain the **decoding of the message body**: MIME part trees, transfer encodings, HTML, images, and archives, where large parsers run over sender-controlled input.

All decoding of the message body (MIME parsing, HTML sanitization, image decoding, QR scanning, ZIP extraction, PKPass parsing) MUST happen inside `src/isolated/`, which runs as the content sanitizer Lambda with only CloudWatch Logs IAM permissions. The processor (`src/processor/`) runs with full IAM (S3, DynamoDB, SQS, Bedrock, Lambda invoke) and must NEVER import or use body-decoding libraries directly. Results from body decoding reach the processor exclusively via the sanitizer Lambda's response payload.

Reading a single header line from the raw header block (up to the first empty line, without a body-decoding library) MAY happen outside `src/isolated/`. Header values remain sender-controlled data and are never trusted for authentication decisions. See `docs/adr/011-content-sanitizer-security-boundary.md` for the full rationale.

Banned imports in `src/processor/`: `jsqr`, `pngjs`, `jpeg-js`, `jszip`, `mailparser`, `dompurify`, `happy-dom`, `node:crypto` (for content hashing of untrusted data). If you need to extract data from the message body, add the extraction logic to `src/isolated/` and return the results in the sanitizer response.

## Behaviour
- Never extract a function/method into a separate class, module, or shared file (e.g. `src/types/index.ts`) unless it is used by two or more classes or files. Single-use helpers stay private in the file that uses them.
- GitHub Actions step summaries render ANSI color codes. Do not strip color from CLI tool output destined for `$GITHUB_STEP_SUMMARY`.
