// REST client, shared types, and agent-friendly error mapping.
// No business logic lives here — each function is a thin wrapper over one
// REST endpoint so that tools.ts stays readable and tests can stub fetch.

export interface BriefGateConfig {
  apiKey: string;
  baseUrl: string;
  /**
   * How `apiKey` was obtained. Never read by apiRequest — it exists only so
   * the `login` tool can tell whether calling it would do anything: a key
   * from `--api-key`/env/an explicit header always overrides the locally
   * stored one, so signing in again would have no effect until it's removed.
   */
  apiKeySource?: 'flag' | 'env' | 'header' | 'file' | 'none';
}

// ─── Domain types ─────────────────────────────────────────────────────────────

export type ItemType =
  | 'text'
  | 'longtext'
  | 'file'
  | 'file_list'
  | 'image'
  | 'color_list'
  | 'select'
  | 'multiselect'
  | 'boolean'
  | 'url'
  | 'secret'
  | 'structured'
  | 'date'
  | 'datetime';

export type ItemStatus = 'pending' | 'submitted' | 'needs_revision' | 'approved';
export type IntakeStatus = 'draft' | 'sent' | 'in_progress' | 'completed' | 'archived';
export type ChaseSchedule = 'default' | 'gentle' | 'aggressive' | 'custom' | 'off';

export interface ItemOption {
  value: string;
  label: string;
}

export interface ItemConstraints {
  formats?: string[];
  min_width?: number;
  min_height?: number;
  max_width?: number;
  max_height?: number;
  max_bytes?: number;
  min_chars?: number;
  max_chars?: number;
  min_count?: number;
  max_count?: number;
  transparent_background?: boolean;
  /** type=date/datetime only, "YYYY-MM-DD", inclusive. */
  min_date?: string;
  /** type=date/datetime only, "YYYY-MM-DD", inclusive. */
  max_date?: string;
}

/**
 * Makes an item visible to the client only while a condition on an earlier
 * item in the same intake holds — e.g. "show `changes` only if `approval`
 * equals 'changes'". Exactly one of `equals`/`in` is set. The server is the
 * authority on whether `item` resolves (it may be a key already on the
 * intake, not necessarily one in the same request).
 */
export interface ShowIf {
  item: string;
  equals?: string | boolean;
  in?: string[];
}

export interface ItemDefinition {
  key: string;
  type: ItemType;
  label: string;
  help?: string;
  required?: boolean;
  constraints?: ItemConstraints;
  schema?: Record<string, unknown>;
  options?: ItemOption[];
  pattern?: string;
  assignee?: 'client' | 'owner';
  /** The answer an agent is proceeding on for an owner decision it cannot make. */
  proposed?: { value: string | string[]; rationale?: string };
  /** Only valid on assignee="client" items — see ShowIf. */
  show_if?: ShowIf;
}

export interface FollowUpAdvice {
  recommended: 'webhook' | 'schedule';
  reason: string;
  webhook: { active_endpoints: number; events: string[]; register_with: string };
  schedule: { check_with: string; every_hours: number; until: string };
}

export interface IntakeCreated {
  intake_id: string;
  portal_url: string;
  status: IntakeStatus;
  items: Array<{ key: string; status: ItemStatus }>;
  follow_up?: FollowUpAdvice;
  folder_id?: string | null;
  /** Present, and false, only when an invitation limit kept the intake a draft. */
  invitation_sent?: false;
  /** Comes with `invitation_sent: false`: which limit, and how to send the draft later. */
  note?: string;
}

export interface IntakeStatusResult {
  intake_id: string;
  status: IntakeStatus;
  progress: { submitted: number; total: number };
  items: Array<{
    key: string;
    status: ItemStatus;
    submitted_at?: string;
    label: string;
    /** Only present on an item that has a show_if condition. */
    show_if?: ShowIf;
    /** Only present on an item that has a show_if condition. */
    visible?: boolean;
    /** A note the client wrote about this item, if any — often qualifies the answer. */
    client_note?: string | null;
  }>;
  chases: Array<{
    channel: string;
    sent_at: string;
    status: string;
    attempt_no: number;
  }>;
  client_last_seen?: string;
  due_date?: string;
  /** The brief shown to the client above the requested items, if one is set. */
  client_brief?: string;
}

export interface IntakeResults {
  intake_id: string;
  status: IntakeStatus;
  results: Record<string, unknown>;
  meta: Record<
    string,
    {
      type: ItemType;
      status: ItemStatus;
      submitted_at?: string;
      /** Only present on an item that has a show_if condition. */
      show_if?: ShowIf;
      /** Only present on an item that has a show_if condition; false means `results.<key>` is null. */
      visible?: boolean;
      /** A note the client wrote about this item, if any — often qualifies the answer. */
      client_note?: string | null;
    }
  >;
}

export interface IntakeListItem {
  intake_id: string;
  project_name: string;
  client_email: string;
  status: IntakeStatus;
  created_at: string;
  due_date?: string;
  portal_url: string;
  folder_id?: string | null;
}

export interface IntakeList {
  intakes: IntakeListItem[];
  total: number;
}

export interface FolderSummary {
  id: string;
  name: string;
  sort_order: number;
  intake_count: number;
  created_at: string;
}

export interface FolderList {
  folders: FolderSummary[];
}

export interface UsageResult {
  plan: string;
  active_intakes: { used: number; limit: number | null };
  storage_bytes: { used: number; limit: number | null };
  requests_this_hour: { used: number; limit: number };
}

// Abort fetch after this many ms so an unresponsive server never stalls the agent.
const FETCH_TIMEOUT_MS = 30_000;

// ─── Core fetch wrapper ───────────────────────────────────────────────────────

export async function apiRequest<T>(
  config: BriefGateConfig,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  // Per-call replacement text for a status code, used where the generic
  // wording below (written for the intake-level routes: a missing intake)
  // would misdescribe what actually went wrong on a route with different 4xx
  // semantics, e.g. reinstating a recipient.
  statusOverrides?: Partial<Record<number, string>>,
): Promise<T> {
  const url = `${config.baseUrl}/v1${path}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  const init: RequestInit = {
    method,
    signal: controller.signal,
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...extraHeaders,
    },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(
        `BriefGate API request timed out after ${FETCH_TIMEOUT_MS / 1000}s — the service may be temporarily unreachable. Try again shortly.`,
      );
    }
    // Network errors (ECONNREFUSED, DNS failure, etc.) — expose cause without leaking config.
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`BriefGate API unreachable: ${detail}. Check your network connection or BRIEFGATE_BASE_URL.`);
  } finally {
    clearTimeout(timeoutId);
  }

  if (!res.ok) {
    return throwApiError(res, statusOverrides);
  }

  if (res.status === 204) {
    return {} as T;
  }

  // Guard against a proxy/CDN returning HTML (e.g. on a 502 that was re-wrapped as 200).
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(
      `BriefGate API returned an unexpected non-JSON response (status ${res.status}). This may indicate a proxy or network issue — try again shortly.`,
    );
  }
}

// Exact text of the 401 case below — exported so callers can recognize this
// specific failure (e.g. to rewrite it into "call login again", or to turn a
// hosted MCP tool response into a real HTTP 401 for OAuth clients) without
// parsing prose.
export const AUTH_FAILED_MESSAGE =
  'Authentication failed — verify your BRIEFGATE_API_KEY is correct and has not been revoked.';

async function throwApiError(
  res: Response,
  statusOverrides?: Partial<Record<number, string>>,
): Promise<never> {
  const override = statusOverrides?.[res.status];
  if (override !== undefined) {
    throw new Error(override);
  }

  let message = '';
  let retryAfter = '';
  try {
    const body = (await res.json()) as { message?: string; error?: string };
    message = body.message ?? body.error ?? '';
  } catch {
    message = res.statusText;
  }
  retryAfter = res.headers.get('Retry-After') ?? '';

  switch (res.status) {
    case 401:
      throw new Error(AUTH_FAILED_MESSAGE);
    case 402:
      throw new Error(
        `Plan limit reached: ${message || 'quota exceeded'} — upgrade your plan or reduce scope.`,
      );
    case 403:
      throw new Error(
        'Access denied — this API key does not have the required scope for this operation.',
      );
    case 404:
      throw new Error(
        'Resource not found — verify the intake_id is correct and belongs to this API key.',
      );
    // A 409 means different things per route (an item that isn't submitted
    // yet, an archived intake, a duplicate folder), and the API's message names
    // which one. createIntake overrides this with its idempotency-key wording.
    case 409:
      throw new Error(
        `Conflict: ${message || 'the request conflicts with the current state of this resource.'}`,
      );
    case 410:
      throw new Error(
        'Gone — this intake has been deleted and all its files purged.',
      );
    case 413:
      throw new Error(
        'Payload too large — reduce the number of items or check file size limits.',
      );
    case 422:
      throw new Error(
        `Invalid request: ${message || 'check the parameters and try again.'}`,
      );
    case 429: {
      const after = retryAfter ? `${retryAfter}s` : 'a moment';
      throw new Error(
        `Rate limited — retry after ${after}. Use webhooks instead of polling to stay within limits.`,
      );
    }
    case 500:
    case 502:
    case 503:
      throw new Error(
        `BriefGate API error ${res.status}: ${message || 'internal server error — try again shortly.'}`,
      );
    default:
      throw new Error(`BriefGate API error ${res.status}: ${message || res.statusText}`);
  }
}

// ─── Typed endpoint wrappers ──────────────────────────────────────────────────

export async function createIntake(
  config: BriefGateConfig,
  payload: unknown,
  idempotencyKey: string,
): Promise<IntakeCreated> {
  return apiRequest<IntakeCreated>(
    config,
    'POST',
    '/intakes',
    payload,
    { 'Idempotency-Key': idempotencyKey },
    {
      409: 'Conflict — an intake with this idempotency key already exists; check list_intakes to find it.',
    },
  );
}

/**
 * One value as one part of a path. An id reaches these tools from a model, which may have read it in
 * somebody's document: "in_1/results?x=" would otherwise turn a status check into another request.
 */
export function segment(value: string): string {
  if (value === '' || value === '.' || value === '..') throw new Error(`Not a valid id: "${value}"`);
  return encodeURIComponent(value);
}

export async function listIntakes(
  config: BriefGateConfig,
  params: {
    status?: string;
    client_email?: string;
    folder_id?: string;
    q?: string;
    limit?: number;
    offset?: number;
  },
): Promise<IntakeList> {
  const qs = new URLSearchParams();
  if (params.status) qs.set('status', params.status);
  if (params.client_email) qs.set('client_email', params.client_email);
  if (params.folder_id) qs.set('folder_id', params.folder_id);
  if (params.q) qs.set('q', params.q);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';
  return apiRequest<IntakeList>(config, 'GET', `/intakes${query}`);
}

export async function getIntakeStatus(
  config: BriefGateConfig,
  intakeId: string,
): Promise<IntakeStatusResult> {
  return apiRequest<IntakeStatusResult>(config, 'GET', `/intakes/${segment(intakeId)}/status`);
}

export async function getIntakeResults(
  config: BriefGateConfig,
  intakeId: string,
  params: { only_new?: boolean; include_pending?: boolean },
): Promise<IntakeResults> {
  const qs = new URLSearchParams();
  if (params.only_new) qs.set('only_new', 'true');
  if (params.include_pending) qs.set('include_pending', 'true');
  const query = qs.toString() ? `?${qs.toString()}` : '';
  return apiRequest<IntakeResults>(config, 'GET', `/intakes/${segment(intakeId)}/results${query}`);
}

export async function addItems(
  config: BriefGateConfig,
  intakeId: string,
  items: ItemDefinition[],
): Promise<IntakeCreated> {
  return apiRequest<IntakeCreated>(config, 'POST', `/intakes/${segment(intakeId)}/items`, { items });
}

export async function updateItem(
  config: BriefGateConfig,
  intakeId: string,
  itemKey: string,
  changes: Record<string, unknown>,
): Promise<{ item: Record<string, unknown>; discarded_submitted_value?: boolean }> {
  return apiRequest(config, 'PATCH', `/intakes/${segment(intakeId)}/items/${segment(itemKey)}`, changes);
}

export async function updateIntake(
  config: BriefGateConfig,
  intakeId: string,
  changes: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return apiRequest(config, 'PATCH', `/intakes/${segment(intakeId)}`, changes, undefined, {
    // This route's only 409 is an archived intake; say so in words an agent
    // can act on rather than relaying the API's wording.
    409: 'This intake is archived and its settings can no longer be changed.',
  });
}

// ─── Recipients ───────────────────────────────────────────────────────────────
//
// The primary client and each also_notify address get their own bounce state.
// These wrap the recipients sub-resource so an agent can manage that list
// after the intake was sent, not just at define_intake time.

export interface RecipientReinstated {
  email: string;
  bounced_at: null;
  still_chasing: boolean;
}

export async function addRecipient(
  config: BriefGateConfig,
  intakeId: string,
  payload: { email: string; name?: string },
): Promise<Record<string, unknown>> {
  return apiRequest(config, 'POST', `/intakes/${segment(intakeId)}/recipients`, payload);
}

export async function removeRecipient(
  config: BriefGateConfig,
  intakeId: string,
  email: string,
): Promise<Record<string, unknown>> {
  return apiRequest(config, 'DELETE', `/intakes/${segment(intakeId)}/recipients/${segment(email)}`);
}

export async function reinstateRecipient(
  config: BriefGateConfig,
  intakeId: string,
  email: string,
): Promise<RecipientReinstated> {
  return apiRequest<RecipientReinstated>(
    config,
    'POST',
    `/intakes/${segment(intakeId)}/recipients/${segment(email)}/reinstate`,
    undefined,
    undefined,
    {
      // The generic 404 text is written for the intake-level routes (a
      // missing intake_id) and would mislead here — the intake exists either
      // way; it's this one address that's wrong. Same for the 409.
      404: `No recipient "${email}" on this intake — check the address, e.g. with get_intake_status.`,
      409: `"${email}" has not bounced — nothing to reinstate.`,
    },
  );
}

export async function requestRevision(
  config: BriefGateConfig,
  intakeId: string,
  itemKey: string,
  note: string,
): Promise<{ status: string; item_key: string }> {
  return apiRequest<{ status: string; item_key: string }>(
    config,
    'POST',
    `/intakes/${segment(intakeId)}/revision`,
    { item_key: itemKey, note },
  );
}

export async function sendChase(
  config: BriefGateConfig,
  intakeId: string,
  channel?: 'email' | 'sms',
): Promise<{ sent: true }> {
  return apiRequest<{ sent: true }>(config, 'POST', `/intakes/${segment(intakeId)}/chase`, {
    ...(channel !== undefined && { channel }),
  });
}

// ─── Webhooks ─────────────────────────────────────────────────────────────────
//
// The REST routes have always accepted an API key ("an agent must be able to
// register its own webhook over MCP/REST rather than the developer having to
// click through the dashboard"), but no MCP tool ever reached them, so the
// only way to set one up was the dashboard. These close that gap.

export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  format: string;
  active: boolean;
  created_at: string;
}

export async function listWebhooks(
  config: BriefGateConfig,
): Promise<{ webhooks: WebhookEndpoint[] }> {
  return apiRequest<{ webhooks: WebhookEndpoint[] }>(config, 'GET', '/webhooks');
}

export async function createWebhook(
  config: BriefGateConfig,
  payload: { url: string; events: string[]; format?: string },
): Promise<WebhookEndpoint & { secret: string }> {
  return apiRequest<WebhookEndpoint & { secret: string }>(config, 'POST', '/webhooks', payload);
}

export async function deleteWebhook(
  config: BriefGateConfig,
  id: string,
): Promise<{ deleted: true }> {
  return apiRequest<{ deleted: true }>(config, 'DELETE', `/webhooks/${segment(id)}`);
}

export async function getUsage(config: BriefGateConfig): Promise<UsageResult> {
  return apiRequest<UsageResult>(config, 'GET', '/usage');
}

// ─── Folders ──────────────────────────────────────────────────────────────────
//
// Folders group intakes by client or project. An intake's folder_id is set at
// creation (createIntake) or moved later (updateIntake) — there is no
// dedicated "move" endpoint, so those two functions carry it, not this section.

export async function listFolders(config: BriefGateConfig): Promise<FolderList> {
  return apiRequest<FolderList>(config, 'GET', '/folders');
}

export async function createFolder(
  config: BriefGateConfig,
  name: string,
): Promise<FolderSummary> {
  return apiRequest<FolderSummary>(config, 'POST', '/folders', { name }, undefined, {
    // This route's only 409 is a duplicate name; point at the tool that
    // finds the existing folder.
    409: `A folder named "${name}" already exists — use list_folders to find it.`,
  });
}
