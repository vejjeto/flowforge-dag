import type { HttpRequestNodeDataSchema } from "@/contracts/workflow";
import { validateSafeExternalUrl } from "@/lib/ssrf";
import type { z } from "zod";
import { interpolateValue } from "./path-utils";

type HttpData = z.infer<typeof HttpRequestNodeDataSchema>;

function resolvePayloadBody(
  data: HttpData,
  input: Record<string, unknown>,
): string | undefined {
  if (data.method === "GET") return undefined;
  const sourceBody =
    data.body && Object.keys(data.body).length > 0 ? data.body : input;
  return JSON.stringify(interpolateValue(sourceBody, input));
}

async function parseResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text.slice(0, 1000);
  }
}

const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Executes an outbound HTTP GET/POST request protected by SSRF validation on the
 * initial URL and every 3xx redirect hop (up to 3 hops), with a 5s timeout per hop.
 */
export async function executeHttpRequestNode(
  data: HttpData,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let currentUrl = String(interpolateValue(data.url, input));
  const bodyText = resolvePayloadBody(data, input);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(data.headers ?? {}),
  };

  let method: "GET" | "POST" = data.method;
  let finalUrl = currentUrl;
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const validation = await validateSafeExternalUrl(currentUrl);
    if (!validation.allowed || !validation.normalizedUrl) {
      throw new Error(
        validation.reason ?? `SSRF guard rejected URL: ${currentUrl}`,
      );
    }
    finalUrl = validation.normalizedUrl;

    const currentResponse = await fetch(finalUrl, {
      method,
      headers,
      redirect: "manual",
      ...(method !== "GET" && bodyText !== undefined ? { body: bodyText } : {}),
      signal: AbortSignal.timeout(5000),
    });

    if (REDIRECT_STATUSES.has(currentResponse.status)) {
      const location = currentResponse.headers.get("location");
      if (!location) {
        throw new Error(
          `HTTP ${currentResponse.status} redirect without Location header`,
        );
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(`Exceeded maximum redirects (${MAX_REDIRECT_HOPS})`);
      }
      currentUrl = new URL(location, finalUrl).toString();
      if (currentResponse.status === 303) {
        method = "GET";
      }
      continue;
    }

    response = currentResponse;
    break;
  }

  if (!response) {
    throw new Error(`No response received from ${finalUrl}`);
  }

  const parsedBody = await parseResponseBody(response);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${finalUrl}`);
  }
  return {
    status: response.status,
    ok: true,
    targetUrl: finalUrl,
    response: parsedBody,
    payloadSent: bodyText ? (JSON.parse(bodyText) as unknown) : null,
  };
}
