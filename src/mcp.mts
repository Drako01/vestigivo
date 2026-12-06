// MCP server of Vestigivo RCA: the evidence analysis of the Control Center, offered as a read-only tool to Lola
// (ArmotuSitio IDE) and any MCP client. Saving cases, hypotheses, verification and provider imports stay in the Control Center.
import { readFile, stat } from 'node:fs/promises';
import { defineServer, defineTool, serveStdio, ToolError, type ServerDefinition } from '@armotusitio/mcp-kit';
import { createCase, importIntoCase } from './core/case';
import { timeline } from './core/correlate';
import { EvidenceFormatError, parseEvidence } from './core/parser';

/** The extension's version, set by the build from package.json. */
declare const __VESTIGIVO_VERSION__: string;

/** Same defaults as the vestigivo.maxImportBytes and vestigivo.maxEvents settings. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 10_000;
const MAX_FILES = 20;
/** Keeps the structured result under the kit's data budget; the summary says when it was cut. */
const MAX_TIMELINE = 200;
const MAX_CORRELATIONS = 100;
const MAX_MESSAGE = 300;

interface AnalyzeInput { files: string[]; title?: string }

const server = defineServer({
  name: 'vestigivo',
  version: __VESTIGIVO_VERSION__,
  // Widened until @armotusitio/mcp-kit 0.1.2, which types tool outputs for exactOptionalPropertyTypes.
  tools: [
    defineTool<AnalyzeInput, Record<string, unknown>>({
      name: 'vestigivo_analyze_evidence',
      description:
        'Reads structured logs and traces of the project (.json, .jsonl, .ndjson, structured .log and OTLP JSON) and returns the redacted timeline and the exact trace, request and parent-span correlations between records. Correlation is not causal proof: no root cause is invented, nothing is saved and no provider is contacted.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          files: {
            type: 'array', minItems: 1, maxItems: MAX_FILES, uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: 512 },
            description: 'Project-relative evidence files to analyze together.',
          },
          title: { type: 'string', maxLength: 180, description: 'Short name of the incident, used only in the result.' },
        },
        required: ['files'],
        additionalProperties: false,
      },
      timeoutMs: 2 * 60_000,
      run: async (input, context) => {
        let incident = createCase(input.title ?? 'Incident analyzed by an AI agent');
        const partial: string[] = [];
        for (const file of input.files) {
          context.signal.throwIfAborted();
          // Refuses paths and links that leave the project.
          const absolute = await context.resolvePath(file);
          if ((await stat(absolute)).size > MAX_FILE_BYTES) {
            throw new ToolError('EXT_VESTIGIVO_FILE_TOO_LARGE', `${file} is larger than ${MAX_FILE_BYTES} bytes; import it in the Control Center.`);
          }
          try {
            const imported = parseEvidence(await readFile(absolute), file, { maxBytes: MAX_FILE_BYTES, maxEvents: MAX_EVENTS });
            if (imported.status === 'PARTIAL') { partial.push(file); }
            incident = importIntoCase(incident, imported);
          } catch (error) {
            if (error instanceof EvidenceFormatError) { throw new ToolError('EXT_VESTIGIVO_EVIDENCE_' + error.code, `${file}: ${error.message}`); }
            throw error;
          }
        }
        const ordered = timeline(incident.observations);
        const events = ordered.slice(0, MAX_TIMELINE).map(({ timestamp, severity, service, message, traceId, requestId, provenance }) => ({
          timestamp, severity, service, message: message.slice(0, MAX_MESSAGE),
          ...(traceId ? { traceId } : {}), ...(requestId ? { requestId } : {}),
          source: incident.sources.find((source) => source.id === provenance.sourceId)?.name ?? provenance.sourceId,
          ...(provenance.line ? { line: provenance.line } : {}),
        }));
        const correlations = incident.correlations.slice(0, MAX_CORRELATIONS)
          .map(({ method, key, observationIds, explanation }) => ({ method, key, records: observationIds.length, explanation }));
        const problems = ordered.filter((observation) => ['ERROR', 'FATAL'].includes(observation.severity));
        const summary = [
          `${incident.sources.length} evidence file(s), ${ordered.length} record(s), ${problems.length} error(s), ${incident.correlations.length} correlation(s)` +
            (ordered.length > MAX_TIMELINE ? `; the timeline below lists the first ${MAX_TIMELINE}` : '') +
            (partial.length ? `; partial import of ${partial.join(', ')}` : '') + '.',
          'Correlation is not causal proof; confirm a hypothesis before calling it the root cause.',
          ...problems.slice(0, 10).map((observation) => `- ${observation.timestamp ?? 'time unknown'} ${observation.severity} ${observation.service ?? 'unknown service'}: ${observation.message.slice(0, 160)}`),
        ].join('\n');
        return {
          summary,
          data: {
            sources: incident.sources.map(({ name, sha256, byteLength, format }) => ({ name, sha256, byteLength, format })),
            records: ordered.length, timeline: events, correlations, limitations: incident.limitations,
          },
        };
      },
    }),
  ] as unknown as ServerDefinition['tools'],
});

export default server;

if (process.argv[2] === 'mcp') { void serveStdio(server); }
