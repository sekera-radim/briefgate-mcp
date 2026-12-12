import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Ajv } from 'ajv';
import {
  TOOLS,
  itemDefinitionSchema,
  itemKeySchema,
  callDefineIntake,
  callGetIntakeStatus,
  callGetIntakeResults,
  callRequestRevision,
  callSendChase,
  callListIntakes,
  callAddItems,
  callUpdateItem,
  callUpdateIntake,
  callManageRecipients,
  callManageWebhook,
  callListFolders,
  callCreateFolder,
  executeTool,
  type ToolResult,
} from '../src/tools.js';
import type { BriefGateConfig } from '../src/client.js';

const config: BriefGateConfig = {
  apiKey: 'bg_test_key',
  baseUrl: 'https://api.briefgate.dev',
};

function mockOk(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    headers: new Headers(),
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});

// ─── itemKeySchema validation ─────────────────────────────────────────────────

describe('itemKeySchema', () => {
  it('accepts valid snake_case keys', () => {
    expect(itemKeySchema.safeParse('logo').success).toBe(true);
    expect(itemKeySchema.safeParse('hero_copy').success).toBe(true);
    expect(itemKeySchema.safeParse('ga4_id').success).toBe(true);
    expect(itemKeySchema.safeParse('a').success).toBe(true);
    expect(itemKeySchema.safeParse('logo2').success).toBe(true);
  });

  it('rejects keys with uppercase letters', () => {
    // "Logo" starts with uppercase — server would reject it and it would be
    // unusable as a property name in typed results
    expect(itemKeySchema.safeParse('Logo').success).toBe(false);
    expect(itemKeySchema.safeParse('heroText').success).toBe(false);
    expect(itemKeySchema.safeParse('LOGO').success).toBe(false);
  });

  it('rejects keys starting with a digit', () => {
    expect(itemKeySchema.safeParse('1logo').success).toBe(false);
  });

  it('rejects keys with spaces or hyphens', () => {
    expect(itemKeySchema.safeParse('hero copy').success).toBe(false);
    expect(itemKeySchema.safeParse('hero-copy').success).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(itemKeySchema.safeParse('').success).toBe(false);
  });
});

// ─── itemDefinitionSchema: cross-field validation ─────────────────────────────

describe('itemDefinitionSchema', () => {
  it('accepts a valid text item', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'ga4_id',
      type: 'text',
      label: 'Google Analytics ID',
      pattern: '^G-[A-Z0-9]+$',
    });
    expect(result.success).toBe(true);
  });

  it('accepts a valid image item with constraints', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'logo',
      type: 'image',
      label: 'Company logo',
      constraints: { formats: ['svg', 'png'], min_width: 512 },
    });
    expect(result.success).toBe(true);
  });

  it('rejects type=select without options (select requires non-empty options[])', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'tier',
      type: 'select',
      label: 'Service tier',
    });
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.some((i) => /options/.test(i.message))).toBe(true);
  });

  it('rejects type=select with empty options array', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'tier',
      type: 'select',
      label: 'Service tier',
      options: [],
    });
    expect(result.success).toBe(false);
  });

  it('accepts type=select with non-empty options', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'tier',
      type: 'select',
      label: 'Service tier',
      options: [
        { value: 'basic', label: 'Basic' },
        { value: 'pro', label: 'Pro' },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('rejects type=structured without schema', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'opening_hours',
      type: 'structured',
      label: 'Opening hours',
    });
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.some((i) => /schema/.test(i.message))).toBe(true);
  });

  it('accepts type=structured with a JSON Schema', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'opening_hours',
      type: 'structured',
      label: 'Opening hours',
      schema: {
        type: 'object',
        properties: { mon_fri: { type: 'string' }, sat: { type: 'string' } },
      },
    });
    expect(result.success).toBe(true);
  });

  it('rejects a secret item with uppercase key "Logo"', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'Logo',
      type: 'image',
      label: 'Logo',
    });
    expect(result.success).toBe(false);
  });

  // assignee=owner is a private to-do for the account holder and never
  // reaches the client portal, so upload/secret types make no sense on it —
  // matches server/src/schemas.ts OWNER_FORBIDDEN_TYPES.
  it('rejects assignee=owner with type=file/file_list/image/secret', () => {
    for (const type of ['file', 'file_list', 'image', 'secret'] as const) {
      const result = itemDefinitionSchema.safeParse({
        key: 'contract',
        type,
        label: 'Signed contract',
        assignee: 'owner',
      });
      expect(result.success).toBe(false);
      const issues = result.success ? [] : result.error.issues;
      expect(issues.some((i) => /assignee=owner/.test(i.message))).toBe(true);
    }
  });

  it('accepts assignee=owner with type=boolean (a plain tick-off task)', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'call_client',
      type: 'boolean',
      label: 'Call the client about scope',
      assignee: 'owner',
    });
    expect(result.success).toBe(true);
  });

  it('accepts a valid date item', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'move_in_date',
      type: 'date',
      label: 'Move-in date',
      constraints: { min_date: '2026-01-01', max_date: '2026-12-31' },
    });
    expect(result.success).toBe(true);
  });

  it('accepts a valid datetime item', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'kickoff_call',
      type: 'datetime',
      label: 'Kickoff call',
    });
    expect(result.success).toBe(true);
  });

  it('rejects min_date/max_date on a type that is not date/datetime', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'hero_copy',
      type: 'longtext',
      label: 'Homepage headline',
      constraints: { min_date: '2026-01-01' },
    });
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.some((i) => /min_date\/max_date are only valid for type=date or type=datetime/.test(i.message))).toBe(true);
  });

  // ─── show_if ──────────────────────────────────────────────────────────────

  it('accepts show_if with equals', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'domain',
      type: 'url',
      label: 'Domain',
      show_if: { item: 'has_domain', equals: true },
    });
    expect(result.success).toBe(true);
  });

  it('accepts show_if with in', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'reason',
      type: 'text',
      label: 'Why?',
      show_if: { item: 'approval', in: ['changes', 'no'] },
    });
    expect(result.success).toBe(true);
  });

  it('rejects show_if with neither equals nor in', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'reason',
      type: 'text',
      label: 'Why?',
      show_if: { item: 'approval' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects show_if with both equals and in', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'reason',
      type: 'text',
      label: 'Why?',
      show_if: { item: 'approval', equals: 'changes', in: ['changes', 'no'] },
    });
    expect(result.success).toBe(false);
  });

  it('rejects show_if on an assignee=owner item (never shown to the client)', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'follow_up_call',
      type: 'boolean',
      label: 'Follow-up call',
      assignee: 'owner',
      show_if: { item: 'approval', equals: 'changes' },
    });
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.some((i) => /show_if is only for assignee=client items/.test(i.message))).toBe(true);
  });
});

// ─── constraintsSchema: cross-field and bound validation ──────────────────────

describe('constraintsSchema (via itemDefinitionSchema.constraints)', () => {
  it('rejects max_bytes over 500 MiB', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'video',
      type: 'file',
      label: 'Promo video',
      constraints: { max_bytes: 500 * 1024 * 1024 + 1 },
    });
    expect(result.success).toBe(false);
  });

  it('rejects min_chars/max_chars over 100000', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'bio',
      type: 'longtext',
      label: 'Bio',
      constraints: { max_chars: 100001 },
    });
    expect(result.success).toBe(false);
  });

  it('rejects min_count greater than max_count', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'photos',
      type: 'file_list',
      label: 'Photos',
      constraints: { min_count: 10, max_count: 5 },
    });
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.some((i) => /min_count must not exceed max_count/.test(i.message))).toBe(true);
  });

  it('rejects min_chars greater than max_chars', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'headline',
      type: 'longtext',
      label: 'Headline',
      constraints: { min_chars: 400, max_chars: 100 },
    });
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.some((i) => /min_chars must not exceed max_chars/.test(i.message))).toBe(true);
  });

  it('accepts constraints within bounds and ordered correctly', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'headline',
      type: 'longtext',
      label: 'Headline',
      constraints: { min_chars: 10, max_chars: 400 },
    });
    expect(result.success).toBe(true);
  });

  it('rejects min_date after max_date', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'move_in_date',
      type: 'date',
      label: 'Move-in date',
      constraints: { min_date: '2026-12-31', max_date: '2026-01-01' },
    });
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.some((i) => /min_date must not be after max_date/.test(i.message))).toBe(true);
  });

  it('rejects a malformed min_date', () => {
    const result = itemDefinitionSchema.safeParse({
      key: 'move_in_date',
      type: 'date',
      label: 'Move-in date',
      constraints: { min_date: '31-12-2026' },
    });
    expect(result.success).toBe(false);
  });
});

// ─── show_if ordering across an items array ───────────────────────────────────
//
// itemDefinitionSchema only validates one item at a time, so the "earlier in
// the list" rule lives in checkShowIfOrdering, applied to the full items array
// by defineIntakeSchema and callAddItems's own schema.

describe('show_if ordering (define_intake / add_items)', () => {
  it('callDefineIntake accepts a show_if that points at an earlier item', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
    );
    const result = await callDefineIntake(config, {
      project_name: 'Test',
      client: { email: 'client@example.com', name: 'Jana' },
      items: [
        { key: 'has_domain', type: 'boolean', label: 'Do you have a domain?' },
        { key: 'domain', type: 'url', label: 'Domain', show_if: { item: 'has_domain', equals: true } },
      ],
    });
    expect(result.isError).toBeFalsy();
  });

  it('callDefineIntake rejects a show_if that points FORWARD in the same items array', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test',
      client: { email: 'client@example.com', name: 'Jana' },
      items: [
        { key: 'domain', type: 'url', label: 'Domain', show_if: { item: 'has_domain', equals: true } },
        { key: 'has_domain', type: 'boolean', label: 'Do you have a domain?' },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/must be defined earlier/);
  });

  it('callDefineIntake rejects a show_if that points at itself', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test',
      client: { email: 'client@example.com', name: 'Jana' },
      items: [
        { key: 'domain', type: 'url', label: 'Domain', show_if: { item: 'domain', equals: true } },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/cannot be the item itself/);
  });

  it('callAddItems allows a show_if pointing at a key not in this call (an item already on the intake)', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'in_progress', items: [] }),
    );
    const result = await callAddItems(config, {
      intake_id: 'in_1',
      items: [{ key: 'domain', type: 'url', label: 'Domain', show_if: { item: 'has_domain', equals: true } }],
    });
    expect(result.isError).toBeFalsy();
  });

  it('callAddItems rejects a show_if pointing forward within the new items', async () => {
    const result = await callAddItems(config, {
      intake_id: 'in_1',
      items: [
        { key: 'domain', type: 'url', label: 'Domain', show_if: { item: 'has_domain', equals: true } },
        { key: 'has_domain', type: 'boolean', label: 'Do you have a domain?' },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/must be defined earlier/);
  });
});

// ─── callDefineIntake: correct endpoint and body ──────────────────────────────

describe('callDefineIntake', () => {
  it('calls POST /v1/intakes with correct body and returns intake_id', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
    );

    const result: ToolResult = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
    });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.text) as Record<string, unknown>;
    expect(parsed['intake_id']).toBe('in_1');
    expect(parsed['portal_url']).toBeDefined();

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/intakes');
    expect(init.method).toBe('POST');
    // Idempotency-Key must be present to protect against agent retry loops
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBeDefined();
  });

  it('returns validation error for missing required fields', async () => {
    const result = await callDefineIntake(config, { project_name: 'Test' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Validation error/);
  });

  it('passes folder_id through to the request body', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
    );

    await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      folder_id: 'fld_1',
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body['folder_id']).toBe('fld_1');
  });

  it('passes client_brief through to the request body', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
    );

    await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      client_brief: "Here's the offer we agreed on.",
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body['client_brief']).toBe("Here's the offer we agreed on.");
  });

  it('rejects a client_brief longer than 5000 characters', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      client_brief: 'a'.repeat(5001),
    });
    expect(result.isError).toBe(true);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  // Zod strips unknown keys by default, so a mistyped parameter used to vanish
  // silently: `send_now` (the field is `send`) was dropped and the invite went
  // out anyway. The API answers 422 for the same body — failing here reports it
  // before the request leaves, naming the key.
  it('rejects an unknown parameter instead of silently dropping it', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      send_now: false,
    });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/send_now/);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  // The API rejects a nameless client, and an agent that hits that only sees an
  // opaque 422 after the request has already gone out. Failing here instead
  // names the field to fill in, and never touches the network.
  it('rejects a client with no name before calling the API', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
    });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/name/i);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  // The chase cadence is the product's whole point, so the tool must pass the
  // custom interval through rather than quietly dropping an unknown field.
  it('forwards a custom cadence, its unit and the cap to the API', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_2', portal_url: 'https://p.briefgate.dev/2', status: 'sent', items: [] }),
    );

    await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      chase_schedule: 'custom',
      chase_interval: 5,
      chase_interval_unit: 'minutes',
      respect_quiet_hours: false,
      max_reminders: 20,
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body['chase_schedule']).toBe('custom');
    expect(body['chase_interval']).toBe(5);
    expect(body['chase_interval_unit']).toBe('minutes');
    expect(body['respect_quiet_hours']).toBe(false);
    expect(body['max_reminders']).toBe(20);
  });

  it('accepts chase_schedule "custom" alone (the server defaults it to every 3 days)', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_3', portal_url: 'https://p.briefgate.dev/3', status: 'sent', items: [] }),
    );

    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      chase_schedule: 'custom',
    });

    expect(result.isError).toBeFalsy();
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body['chase_interval']).toBeUndefined();
  });

  it.each([0, -1, 2.5])('rejects a non-positive chase_interval (%s)', async bad => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      chase_schedule: 'custom',
      chase_interval: bad,
      chase_interval_unit: 'minutes',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Validation error/);
  });

  it('rejects an unknown chase_interval_unit', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      chase_schedule: 'custom',
      chase_interval: 2,
      chase_interval_unit: 'fortnights',
    });
    expect(result.isError).toBe(true);
  });

  it.each([0, -1, 1001, 2.5])('rejects an invalid max_reminders (%s)', async bad => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      max_reminders: bad,
    });
    expect(result.isError).toBe(true);
  });

  it('rejects an unknown chase_schedule', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      chase_schedule: 'nag_hourly',
    });
    expect(result.isError).toBe(true);
  });

  it('returns validation error when items contain select without options', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test',
      client: { email: 'c@e.com', name: 'Jana Nováková' },
      items: [{ key: 'tier', type: 'select', label: 'Tier' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/options/);
  });

  it('returns validation error when item key is "Logo" (uppercase)', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test',
      client: { email: 'c@e.com', name: 'Jana Nováková' },
      items: [{ key: 'Logo', type: 'image', label: 'Company logo' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Validation error/);
  });

  it('derives a stable idempotency key (same args → same key)', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
      )
      .mockResolvedValueOnce(
        mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
      );

    const args = {
      project_name: 'Same Project',
      client: { email: 'same@client.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image' as const, label: 'Logo' }],
    };

    await callDefineIntake(config, args);
    await callDefineIntake(config, args);

    const key1 = (vi.mocked(fetch).mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    const key2 = (vi.mocked(fetch).mock.calls[1] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(key1['Idempotency-Key']).toBe(key2['Idempotency-Key']);
  });

  it('derives different idempotency keys when items differ (prevents collision for new project same client)', async () => {
    // Two separate intakes: same project_name + client but different items (e.g. a new project
    // scope a year later). They must NOT share an idempotency key or the second will be rejected
    // as a duplicate by the server and the client never gets an invite.
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
      )
      .mockResolvedValueOnce(
        mockOk({ intake_id: 'in_2', portal_url: 'https://p.briefgate.dev/2', status: 'sent', items: [] }),
      );

    const baseArgs = { project_name: 'Web', client: { email: 'client@firma.cz', name: 'Jana Nováková' } };

    await callDefineIntake(config, {
      ...baseArgs,
      items: [{ key: 'logo', type: 'image' as const, label: 'Logo' }],
    });
    await callDefineIntake(config, {
      ...baseArgs,
      items: [{ key: 'logo', type: 'image' as const, label: 'Logo' }, { key: 'hero_copy', type: 'text' as const, label: 'Hero copy' }],
    });

    const key1 = (vi.mocked(fetch).mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    const key2 = (vi.mocked(fetch).mock.calls[1] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(key1['Idempotency-Key']).not.toBe(key2['Idempotency-Key']);
  });

  it('idempotency key is stable regardless of items array order', async () => {
    // Items provided in different order should hash to the same key so that
    // an agent reordering the array does not accidentally bypass deduplication.
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
      )
      .mockResolvedValueOnce(
        mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'sent', items: [] }),
      );

    const baseArgs = { project_name: 'Web', client: { email: 'client@firma.cz', name: 'Jana Nováková' } };

    await callDefineIntake(config, {
      ...baseArgs,
      items: [
        { key: 'logo', type: 'image' as const, label: 'Logo' },
        { key: 'hero_copy', type: 'text' as const, label: 'Hero copy' },
      ],
    });
    await callDefineIntake(config, {
      ...baseArgs,
      items: [
        { key: 'hero_copy', type: 'text' as const, label: 'Hero copy' },
        { key: 'logo', type: 'image' as const, label: 'Logo' },
      ],
    });

    const key1 = (vi.mocked(fetch).mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    const key2 = (vi.mocked(fetch).mock.calls[1] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(key1['Idempotency-Key']).toBe(key2['Idempotency-Key']);
  });
});

// ─── clientSchema: timezone and also_notify validation ────────────────────────

describe('callDefineIntake — client validation', () => {
  it('rejects a non-IANA timezone before calling the API', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková', timezone: 'CET' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/IANA timezone/i);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('accepts a valid IANA timezone', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_tz', portal_url: 'https://p.briefgate.dev/tz', status: 'sent', items: [] }),
    );
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková', timezone: 'Europe/Prague' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
    });
    expect(result.isError).toBeFalsy();
  });

  it('rejects also_notify containing the same address as the primary client', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: {
        email: 'client@example.com',
        name: 'Jana Nováková',
        also_notify: [{ email: 'Client@Example.com', name: 'Duplicate' }],
      },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/already on the intake/i);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('rejects two also_notify entries with the same address', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: {
        email: 'client@example.com',
        name: 'Jana Nováková',
        also_notify: [
          { email: 'director@example.com', name: 'A' },
          { email: 'director@example.com', name: 'B' },
        ],
      },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/already on the intake/i);
  });
});

// ─── callGetIntakeStatus ──────────────────────────────────────────────────────

describe('callGetIntakeStatus', () => {
  it('calls GET /v1/intakes/:id/status', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_1', status: 'in_progress', progress: { submitted: 1, total: 3 }, items: [], chases: [] }),
    );

    const result = await callGetIntakeStatus(config, { intake_id: 'in_1' });

    expect(result.isError).toBeFalsy();
    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toContain('/v1/intakes/in_1/status');
  });

  it('returns validation error for missing intake_id', async () => {
    const result = await callGetIntakeStatus(config, {});
    expect(result.isError).toBe(true);
  });
});

// ─── callGetIntakeResults ─────────────────────────────────────────────────────

describe('callGetIntakeResults', () => {
  it('calls GET /v1/intakes/:id/results', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_1', status: 'completed', results: { logo: 'https://signed.url/logo.png' }, meta: {} }),
    );

    const result = await callGetIntakeResults(config, { intake_id: 'in_1', only_new: true });

    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toContain('/v1/intakes/in_1/results');
    expect(url).toContain('only_new=true');
    expect(result.isError).toBeFalsy();
  });
});

// ─── callRequestRevision ──────────────────────────────────────────────────────

describe('callRequestRevision', () => {
  it('calls POST /v1/intakes/:id/revision', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ status: 'revision_requested', item_key: 'logo' }),
    );

    const result = await callRequestRevision(config, {
      intake_id: 'in_1',
      item_key: 'logo',
      note: 'Logo is blurry, minimum 512px PNG or SVG required',
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/intakes/in_1/revision');
    expect(init.method).toBe('POST');
    expect(result.isError).toBeFalsy();
  });
});

// ─── callSendChase ────────────────────────────────────────────────────────────

describe('callSendChase', () => {
  it('calls POST /v1/intakes/:id/chase', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ sent: true }));

    const result = await callSendChase(config, { intake_id: 'in_1', channel: 'email' });

    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toContain('/v1/intakes/in_1/chase');
    expect(result.isError).toBeFalsy();
  });
});

// ─── callListIntakes ──────────────────────────────────────────────────────────

describe('callListIntakes', () => {
  it('calls GET /v1/intakes with filters', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intakes: [], total: 0 }));

    await callListIntakes(config, { status: 'completed', limit: 5 });

    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toContain('/v1/intakes');
    expect(url).toContain('status=completed');
    expect(url).toContain('limit=5');
  });

  it('works with no filters', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intakes: [], total: 0 }));

    const result = await callListIntakes(config, {});
    expect(result.isError).toBeFalsy();
  });

  it('passes folder_id through, including the literal "none"', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intakes: [], total: 0 }));

    await callListIntakes(config, { folder_id: 'none' });

    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toContain('folder_id=none');
  });

  it('passes q through as a free-text search', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intakes: [], total: 0 }));

    await callListIntakes(config, { q: 'Finance' });

    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toContain('q=Finance');
  });
});

// ─── callAddItems ─────────────────────────────────────────────────────────────

describe('callAddItems', () => {
  it('calls POST /v1/intakes/:id/items', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_1', portal_url: 'https://p.briefgate.dev/1', status: 'in_progress', items: [] }),
    );

    const result = await callAddItems(config, {
      intake_id: 'in_1',
      items: [{ key: 'favicon', type: 'image', label: 'Favicon' }],
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/intakes/in_1/items');
    expect(init.method).toBe('POST');
    expect(result.isError).toBeFalsy();
  });

  it('returns validation error for structured item without schema', async () => {
    const result = await callAddItems(config, {
      intake_id: 'in_1',
      items: [{ key: 'opening_hours', type: 'structured', label: 'Opening hours' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/schema/);
  });
});

// ─── callUpdateItem ───────────────────────────────────────────────────────────

// The situation: you asked for an image and the client only has the logo as a
// PDF. Widening the item is what unblocks them, so the tool has to reach the
// right endpoint and refuse the changes that would leave the item unusable.
describe('callUpdateItem', () => {
  it('PATCHes the single item, not the intake', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ item: { key: 'logo', type: 'file' } }));

    const result = await callUpdateItem(config, {
      intake_id: 'in_1',
      item_key: 'logo',
      type: 'file',
      constraints: { formats: ['svg', 'png', 'pdf'] },
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/intakes/in_1/items/logo');
    expect(init.method).toBe('PATCH');
    expect(result.isError).toBeFalsy();
  });

  // The key and the id address the item; sending them as changes would ask the
  // server to rename it, which it refuses.
  it('sends only the changed fields, not the addressing ones', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ item: { key: 'logo' } }));

    await callUpdateItem(config, { intake_id: 'in_1', item_key: 'logo', label: 'Logo firmy' });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({ label: 'Logo firmy' });
  });

  it('refuses a call that changes nothing', async () => {
    const result = await callUpdateItem(config, { intake_id: 'in_1', item_key: 'logo' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/at least one field/i);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('will not rename the key', async () => {
    const result = await callUpdateItem(config, { intake_id: 'in_1', item_key: 'logo', key: 'brand_logo' });
    expect(result.isError).toBe(true);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('passes the discard flag through once the caller opts in', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ item: { key: 'logo' }, discarded_submitted_value: true }));

    await callUpdateItem(config, {
      intake_id: 'in_1',
      item_key: 'logo',
      type: 'file',
      discard_submitted_value: true,
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ discard_submitted_value: true });
  });

  it('sends a new show_if condition', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ item: { key: 'domain' } }));

    await callUpdateItem(config, {
      intake_id: 'in_1',
      item_key: 'domain',
      show_if: { item: 'has_domain', equals: true },
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ show_if: { item: 'has_domain', equals: true } });
  });

  // show_if: null clears the condition — the server is the authority on
  // whether a non-null `item` resolves, since it may name any item already on
  // the intake, not just one in this one call.
  it('clears show_if with show_if: null', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ item: { key: 'domain' } }));

    await callUpdateItem(config, { intake_id: 'in_1', item_key: 'domain', show_if: null });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ show_if: null });
  });

  it('rejects a show_if with neither equals nor in', async () => {
    const result = await callUpdateItem(config, {
      intake_id: 'in_1',
      item_key: 'domain',
      show_if: { item: 'has_domain' },
    });
    expect(result.isError).toBe(true);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

// The situation: a sent intake needs its cadence, deadline, or client details
// changed without deleting and recreating it (which would re-send the invite).
describe('callUpdateIntake', () => {
  it('PATCHes the intake with only the changed fields', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intake_id: 'in_1', status: 'sent' }));

    const result = await callUpdateIntake(config, {
      intake_id: 'in_1',
      due_date: '2026-12-01',
      max_reminders: 'unlimited',
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/intakes/in_1');
    expect(url).not.toContain('/items');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({ due_date: '2026-12-01', max_reminders: 'unlimited' });
    expect(result.isError).toBeFalsy();
  });

  it('accepts client name/phone/timezone changes', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intake_id: 'in_1' }));

    await callUpdateIntake(config, {
      intake_id: 'in_1',
      client: { name: 'Jana Nováková', phone: null, timezone: 'Europe/Prague' },
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      client: { name: 'Jana Nováková', phone: null, timezone: 'Europe/Prague' },
    });
  });

  // The portal link and magic token are bound to the client's address — this
  // tool must not be able to touch it, in either direction.
  it('rejects a client.email field before it reaches the API', async () => {
    const result = await callUpdateIntake(config, {
      intake_id: 'in_1',
      client: { email: 'new@example.com' },
    });
    expect(result.isError).toBe(true);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('refuses a call that changes nothing', async () => {
    const result = await callUpdateIntake(config, { intake_id: 'in_1' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/at least one field/i);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('moves the intake to a folder', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intake_id: 'in_1' }));

    await callUpdateIntake(config, { intake_id: 'in_1', folder_id: 'fld_1' });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ folder_id: 'fld_1' });
  });

  it('replaces the client_brief', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intake_id: 'in_1' }));

    await callUpdateIntake(config, { intake_id: 'in_1', client_brief: 'Updated offer details.' });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ client_brief: 'Updated offer details.' });
  });

  it('clears the client_brief with client_brief: null', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intake_id: 'in_1' }));

    await callUpdateIntake(config, { intake_id: 'in_1', client_brief: null });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ client_brief: null });
  });

  it('clears the folder with folder_id: null', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intake_id: 'in_1' }));

    await callUpdateIntake(config, { intake_id: 'in_1', folder_id: null });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ folder_id: null });
  });

  it('refuses a client object with no fields to change', async () => {
    const result = await callUpdateIntake(config, { intake_id: 'in_1', client: {} });
    expect(result.isError).toBe(true);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  // Error mapping itself (the wording of the 409) is exercised in
  // client.test.ts, against updateIntake directly — this only checks the
  // failure actually propagates as a rejection an MCP host will surface.
  it('propagates an archived-intake error', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: 'intake_archived' }),
      headers: new Headers(),
    } as unknown as Response);

    await expect(
      callUpdateIntake(config, { intake_id: 'in_1', project_name: 'New name' }),
    ).rejects.toThrow(/archived/i);
  });
});

// The situation: a bounced address needs reinstating, or someone new needs
// adding to (or removing from) who gets the invite and the reminders.
describe('callManageRecipients', () => {
  it('add: POSTs the address and name to the recipients endpoint', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ email: 'extra@example.com' }));

    const result = await callManageRecipients(config, {
      intake_id: 'in_1',
      action: 'add',
      email: 'extra@example.com',
      name: 'Petr',
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/intakes/in_1/recipients');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ email: 'extra@example.com', name: 'Petr' });
    expect(result.isError).toBeFalsy();
  });

  it('remove: DELETEs the address from the recipients endpoint', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ deleted: true }));

    await callManageRecipients(config, { intake_id: 'in_1', action: 'remove', email: 'extra@example.com' });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/intakes/in_1/recipients/extra%40example.com');
    expect(init.method).toBe('DELETE');
  });

  it('reinstate: POSTs to the reinstate endpoint', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ email: 'extra@example.com', bounced_at: null, still_chasing: true }),
    );

    const result = await callManageRecipients(config, {
      intake_id: 'in_1',
      action: 'reinstate',
      email: 'extra@example.com',
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/intakes/in_1/recipients/extra%40example.com/reinstate');
    expect(init.method).toBe('POST');
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.text)).toEqual({ email: 'extra@example.com', bounced_at: null, still_chasing: true });
  });

  // The generic 404/409 text elsewhere talks about a missing intake_id or a
  // duplicate idempotency key — neither applies to an address on an intake
  // that exists, so this endpoint needs its own wording (asserted in
  // client.test.ts against reinstateRecipient directly). Here we only check
  // the failure propagates as a rejection through the tool layer.
  it('reinstate: propagates a not-on-intake error (404)', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: 'recipient_not_found' }),
      headers: new Headers(),
    } as unknown as Response);

    await expect(
      callManageRecipients(config, { intake_id: 'in_1', action: 'reinstate', email: 'ghost@example.com' }),
    ).rejects.toThrow(/ghost@example\.com/);
  });

  it('reinstate: propagates a never-bounced error (409)', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: 'recipient_not_bounced' }),
      headers: new Headers(),
    } as unknown as Response);

    await expect(
      callManageRecipients(config, { intake_id: 'in_1', action: 'reinstate', email: 'fine@example.com' }),
    ).rejects.toThrow(/has not bounced/i);
  });

  it('rejects an unknown action', async () => {
    const result = await callManageRecipients(config, {
      intake_id: 'in_1',
      action: 'archive',
      email: 'extra@example.com',
    });
    expect(result.isError).toBe(true);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

// ─── cadence notices: what a fast cadence quietly implies ─────────────────────

describe('callDefineIntake — cadence notices', () => {
  function ok() {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ intake_id: 'in_n', portal_url: 'https://p.briefgate.dev/n', status: 'sent', items: [] }),
    );
  }

  async function notices(extra: Record<string, unknown>): Promise<string[]> {
    ok();
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      ...extra,
    });
    expect(result.isError).toBeFalsy();
    return (JSON.parse(result.text) as { notices?: string[] }).notices ?? [];
  }

  it('warns about the 3-reminder cap for an hourly cadence', async () => {
    const n = await notices({ chase_schedule: 'custom', chase_interval: 1, chase_interval_unit: 'hours' });
    expect(n.join(' ')).toMatch(/max_reminders/);
    expect(n.join(' ')).toMatch(/unlimited/);
  });

  it('warns that quiet hours will pause an hourly cadence overnight', async () => {
    const n = await notices({ chase_schedule: 'custom', chase_interval: 1, chase_interval_unit: 'hours' });
    expect(n.join(' ')).toMatch(/respect_quiet_hours/);
    expect(n.join(' ')).toMatch(/08:00/);
  });

  // Nothing to warn about once the caller has already decided.
  it('stays quiet when the caller set both explicitly', async () => {
    const n = await notices({
      chase_schedule: 'custom',
      chase_interval: 1,
      chase_interval_unit: 'hours',
      max_reminders: 'unlimited',
      respect_quiet_hours: false,
    });
    expect(n).toEqual([]);
  });

  it('says nothing for a daily or longer cadence', async () => {
    expect(await notices({ chase_schedule: 'custom', chase_interval: 2, chase_interval_unit: 'days' })).toEqual([]);
    expect(await notices({ chase_schedule: 'default' })).toEqual([]);
  });

  it('explains that an explicit time overrides quiet hours', async () => {
    const n = await notices({ chase_schedule: 'custom', chase_at_time: '07:00' });
    expect(n.join(' ')).toMatch(/07:00/);
    expect(n.join(' ')).toMatch(/overrides quiet hours/);
  });

  it('accepts "unlimited" and forwards it to the API', async () => {
    ok();
    await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      max_reminders: 'unlimited',
    });
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect((JSON.parse(init.body as string) as Record<string, unknown>)['max_reminders']).toBe('unlimited');
  });

  it('rejects a max_reminders string that is not "unlimited"', async () => {
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      max_reminders: 'forever',
    });
    expect(result.isError).toBe(true);
  });
});

// ─── manage_webhook ───────────────────────────────────────────────────────────
//
// The REST routes accepted an API key from the start, but no MCP tool reached
// them, so an agent could verify an incoming webhook and never register one.

describe('callManageWebhook', () => {
  it('creates an endpoint and tells the caller to store the secret', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockOk({ id: 'whe_1', url: 'https://x.dev/h', events: ['intake.completed'], secret: 'whsec_abc' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await callManageWebhook(config, {
      action: 'create',
      url: 'https://x.dev/h',
      events: ['intake.completed'],
    });

    expect(res.isError).toBeFalsy();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.briefgate.dev/v1/webhooks');
    expect(init.method).toBe('POST');
    // The secret is returned exactly once, so the reply has to say so — an
    // agent that treats it as retrievable loses it.
    expect(res.text).toContain('whsec_abc');
    expect(res.text).toMatch(/only on creation/i);
  });

  it('lists endpoints without needing any other argument', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockOk({ webhooks: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await callManageWebhook(config, { action: 'list' });
    expect(res.isError).toBeFalsy();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
    expect(url).toBe('https://api.briefgate.dev/v1/webhooks');
    expect(init?.method ?? 'GET').toBe('GET');
  });

  it('deletes by id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockOk({ deleted: true }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await callManageWebhook(config, { action: 'delete', webhook_id: 'whe_1' });
    expect(res.isError).toBeFalsy();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.briefgate.dev/v1/webhooks/whe_1');
    expect(init.method).toBe('DELETE');
  });

  it('refuses create without url or events, naming the action', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const noUrl = await callManageWebhook(config, { action: 'create', events: ['intake.completed'] });
    const noEvents = await callManageWebhook(config, { action: 'create', url: 'https://x.dev/h' });

    expect(noUrl.isError).toBe(true);
    expect(noEvents.isError).toBe(true);
    expect(noUrl.text).toContain('create');
    // Nothing may reach the API on a request that cannot succeed.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses delete without an id', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await callManageWebhook(config, { action: 'delete' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('webhook_id');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown event rather than passing it through', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await callManageWebhook(config, {
      action: 'create',
      url: 'https://x.dev/h',
      events: ['intake.finished'],
    });
    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── folders ──────────────────────────────────────────────────────────────────
//
// Folders group intakes by client or project. list_folders is a plain read;
// create_folder is the only write, and its one failure mode (a duplicate name)
// needs to name the folder rather than repeat the generic idempotency-key text.

describe('callListFolders', () => {
  it('calls GET /v1/folders and returns the list', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockOk({ folders: [{ id: 'fld_1', name: 'Acme Inc', sort_order: 0, intake_count: 3, created_at: '2026-09-04T00:00:00Z' }] }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await callListFolders(config, {});

    expect(res.isError).toBeFalsy();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
    expect(url).toBe('https://api.briefgate.dev/v1/folders');
    expect(init?.method ?? 'GET').toBe('GET');
    const parsed = JSON.parse(res.text) as { folders: unknown[] };
    expect(parsed.folders).toHaveLength(1);
  });
});

describe('callCreateFolder', () => {
  it('calls POST /v1/folders with the name', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockOk({ id: 'fld_1', name: 'Acme Inc', sort_order: 0, intake_count: 0, created_at: '2026-09-04T00:00:00Z' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await callCreateFolder(config, { name: 'Acme Inc' });

    expect(res.isError).toBeFalsy();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.briefgate.dev/v1/folders');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ name: 'Acme Inc' });
  });

  it('rejects an empty name before it reaches the API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await callCreateFolder(config, { name: '  ' });
    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown parameter', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await callCreateFolder(config, { name: 'Acme Inc', color: 'blue' });
    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── decisions ────────────────────────────────────────────────────────────────
//
// An agent must be able to pose a question it cannot answer and keep working.
// What these hold onto is that a proposal is only ever accepted where it can
// actually mean something — otherwise it is a value going nowhere.

describe('decision items', () => {
  const priceDecision = (extra: Record<string, unknown> = {}) => ({
    key: 'discount_price',
    type: 'select',
    assignee: 'owner',
    label: 'What does the discounted subscription cost?',
    options: [
      { value: '19', label: '$19/month' },
      { value: '29', label: '$29/month' },
    ],
    ...extra,
  });

  const define = (item: Record<string, unknown>) =>
    callDefineIntake(config, {
      project_name: 'P',
      client: { email: 'c@example.com', name: 'Petr' },
      items: [item],
    });

  it('accepts a proposal on an owner select', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockOk({ intake_id: 'in_1', portal_url: 'u', status: 'sent' }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await define(priceDecision({ proposed: { value: '19', rationale: 'benchmark' } }));
    expect(res.isError).toBeFalsy();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sent = JSON.parse(String(init.body)) as { items: Record<string, unknown>[] };
    expect(sent.items[0]!['proposed']).toEqual({ value: '19', rationale: 'benchmark' });
  });

  it('accepts multiselect with an array proposal', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockOk({ intake_id: 'in_1', portal_url: 'u', status: 'sent' }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await define(
      priceDecision({ type: 'multiselect', proposed: { value: ['19', '29'] }, constraints: { max_count: 2 } }),
    );
    expect(res.isError).toBeFalsy();
  });

  it('refuses a proposal on a client item before it reaches the API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await define(priceDecision({ assignee: 'client', proposed: { value: '19' } }));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/assignee=owner/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a proposal on a type with no options', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await define({
      key: 'note',
      type: 'text',
      assignee: 'owner',
      label: 'Note',
      proposed: { value: 'x' },
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/select or type=multiselect/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires options on a multiselect', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await define({ key: 'langs', type: 'multiselect', label: 'Languages' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/non-empty options/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/**
 * A client uses readOnlyHint to decide what it may call without asking, and
 * destructiveHint to decide what it must ask about first. An annotation that
 * flatters a tool is therefore worse than no annotation at all, and the
 * Connectors Directory rejects a server whose tools carry neither.
 */
describe('tool annotations', () => {
  it('gives every tool a title and the applicable hints', () => {
    for (const tool of TOOLS) {
      expect(tool.title, `${tool.name} has no title`).toBeTruthy();
      expect(tool.annotations?.title, `${tool.name} has no annotations.title`).toBeTruthy();
      expect(typeof tool.annotations?.readOnlyHint, `${tool.name}`).toBe('boolean');
      expect(typeof tool.annotations?.destructiveHint, `${tool.name}`).toBe('boolean');
      // OpenAI's directory rejects a tool with any of the four hints missing.
      expect(typeof tool.annotations?.idempotentHint, `${tool.name}`).toBe('boolean');
      // Every tool reaches the BriefGate API over the network — `logout`
      // included, now that it best-effort revokes the key server-side.
      expect(tool.annotations?.openWorldHint, `${tool.name}`).toBe(true);
    }
  });

  it('marks only the genuine reads as read-only', () => {
    const readOnly = TOOLS.filter(t => t.annotations?.readOnlyHint).map(t => t.name).sort();
    expect(readOnly).toEqual(['get_intake_status', 'list_folders', 'list_intakes']);
  });

  it('does not call get_intake_results a read', () => {
    // It burns a one-time secret and can start the deletion clock on the
    // client's contents. Both are irreversible; neither is a read.
    const results = TOOLS.find(t => t.name === 'get_intake_results');
    expect(results?.annotations?.readOnlyHint).toBe(false);
    expect(results?.annotations?.destructiveHint).toBe(true);
  });

  it('warns before the tools that can throw work away', () => {
    const destructive = TOOLS.filter(t => t.annotations?.destructiveHint).map(t => t.name).sort();
    expect(destructive).toEqual([
      'get_intake_results',
      'logout',
      'manage_recipients',
      'manage_webhook',
      'update_item',
    ]);
  });
});

// ─── executeTool: name → handler dispatch ─────────────────────────────────────
//
// The call* tests above exercise each handler directly. What an MCP host
// actually sends is the tool name, so a typo in one `case` would leave a tool
// advertised in TOOLS but answering "Unknown tool". login and logout are
// dispatched in tools-login.test.ts — logout touches the credentials file.

describe('executeTool dispatch', () => {
  const intake = { intake_id: 'in_1' };
  const cases: [name: string, args: Record<string, unknown>, path: string][] = [
    [
      'define_intake',
      {
        project_name: 'Test Project',
        client: { email: 'client@example.com', name: 'Jana Nováková' },
        items: [{ key: 'logo', type: 'image', label: 'Logo' }],
      },
      '/v1/intakes',
    ],
    ['get_intake_status', intake, '/v1/intakes/in_1/status'],
    ['get_intake_results', intake, '/v1/intakes/in_1/results'],
    ['request_revision', { ...intake, item_key: 'logo', note: 'Logo is blurry' }, '/v1/intakes/in_1/revision'],
    ['send_chase', { ...intake, channel: 'email' }, '/v1/intakes/in_1/chase'],
    ['list_intakes', {}, '/v1/intakes'],
    ['add_items', { ...intake, items: [{ key: 'favicon', type: 'image', label: 'Favicon' }] }, '/v1/intakes/in_1/items'],
    ['update_item', { ...intake, item_key: 'logo', label: 'Logo firmy' }, '/v1/intakes/in_1/items/logo'],
    ['update_intake', { ...intake, due_date: '2026-12-01' }, '/v1/intakes/in_1'],
    ['manage_recipients', { ...intake, action: 'add', email: 'extra@example.com' }, '/v1/intakes/in_1/recipients'],
    ['manage_webhook', { action: 'list' }, '/v1/webhooks'],
    ['list_folders', {}, '/v1/folders'],
    ['create_folder', { name: 'Acme Inc' }, '/v1/folders'],
  ];

  it.each(cases)('routes %s to its endpoint', async (name, args, path) => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intake_id: 'in_1', webhooks: [], folders: [] }));

    const result = await executeTool(name, config, args);

    expect(result.isError, result.text).toBeFalsy();
    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(new URL(url).pathname).toBe(path);
  });

  it('dispatches every advertised tool', () => {
    const covered = new Set([...cases.map(([name]) => name), 'login', 'logout']);
    expect(TOOLS.map(t => t.name).filter(name => !covered.has(name))).toEqual([]);
  });

  it('reports an unknown tool name as an error', async () => {
    const result = await executeTool('delete_intake', config, {});
    expect(result.isError).toBe(true);
    expect(result.text).toContain('delete_intake');
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

// ─── outputSchema / structuredContent ─────────────────────────────────────────
//
// A tool's outputSchema promises MCP/Apps-SDK clients a stable JSON shape for
// structuredContent. jsonResult() (src/tools.ts) builds `text` and
// structuredContent from the same object so they cannot drift apart, but
// nothing stops a future edit to a TOOLS entry's outputSchema, or to what a
// call* function returns, from breaking that promise — these tests lock both
// halves against regression.

const ajv = new Ajv({ strict: false, allErrors: true });

// login/logout return human prose (see the comment on each TOOLS entry), not
// JSON — there is no stable shape to declare an outputSchema for.
const TOOLS_WITHOUT_OUTPUT_SCHEMA = new Set(['login', 'logout']);

function outputSchemaOf(name: string): object | undefined {
  return (TOOLS.find(t => t.name === name) as { outputSchema?: object } | undefined)?.outputSchema;
}

function expectStructuredContentValid(toolName: string, value: unknown): void {
  const schema = outputSchemaOf(toolName);
  if (!schema) throw new Error(`${toolName} has no outputSchema to validate against`);
  expect(value, `${toolName} returned no structuredContent`).toBeDefined();
  const validate = ajv.compile(schema);
  const ok = validate(value);
  expect(ok, `${toolName} structuredContent does not match its outputSchema: ${JSON.stringify(validate.errors)}`).toBe(true);
}

describe('tool outputSchema', () => {
  it('declares an outputSchema for every tool except the documented prose ones', () => {
    for (const tool of TOOLS) {
      const schema = outputSchemaOf(tool.name);
      if (TOOLS_WITHOUT_OUTPUT_SCHEMA.has(tool.name)) {
        expect(schema, `${tool.name} should not have an outputSchema`).toBeUndefined();
      } else {
        expect(schema, `${tool.name} has no outputSchema`).toBeDefined();
      }
    }
  });

  it('compiles every declared outputSchema as valid JSON Schema', () => {
    for (const tool of TOOLS) {
      const schema = outputSchemaOf(tool.name);
      if (!schema) continue;
      expect(() => ajv.compile(schema), `${tool.name}'s outputSchema does not compile`).not.toThrow();
    }
  });
});

describe('structuredContent matches outputSchema', () => {
  it('define_intake', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      intake_id: 'in_1',
      portal_url: 'https://p.briefgate.dev/1',
      status: 'sent',
      items: [{ key: 'logo', status: 'pending' }],
      follow_up: {
        recommended: 'schedule',
        reason: 'no webhook registered',
        webhook: { active_endpoints: 0, events: [], register_with: 'manage_webhook' },
        schedule: { check_with: 'get_intake_status', every_hours: 24, until: '2026-12-01' },
      },
    }));
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
    });
    expectStructuredContentValid('define_intake', result.structuredContent);
    // The invitation went out, so there is nothing to say about it.
    expect(result.structuredContent).not.toHaveProperty('invitation_sent');
  });

  // When an invitation limit is hit the API keeps the intake as a draft and
  // says so. These two fields were dropped on the way to the agent, which was
  // left with status "draft" and no way to know the client was never emailed.
  it('define_intake passes on that the invitation was not sent', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      intake_id: 'in_1',
      portal_url: 'https://p.briefgate.dev/1',
      status: 'draft',
      items: [{ key: 'logo', status: 'pending' }],
      invitation_sent: false,
      note: 'Daily invitation limit of the free plan reached — the intake was created as a draft.',
    }));
    const result = await callDefineIntake(config, {
      project_name: 'Test Project',
      client: { email: 'client@example.com', name: 'Jana Nováková' },
      items: [{ key: 'logo', type: 'image', label: 'Logo' }],
    });
    expectStructuredContentValid('define_intake', result.structuredContent);
    expect(result.structuredContent).toMatchObject({
      status: 'draft',
      invitation_sent: false,
      note: expect.stringMatching(/daily invitation limit/i),
    });
  });

  it('get_intake_status', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      intake_id: 'in_1',
      status: 'in_progress',
      progress: { submitted: 1, total: 2 },
      items: [{ key: 'logo', status: 'submitted', label: 'Logo', submitted_at: '2026-01-01T00:00:00Z' }],
      chases: [{ channel: 'email', sent_at: '2026-01-01T00:00:00Z', status: 'delivered', attempt_no: 1 }],
    }));
    const result = await callGetIntakeStatus(config, { intake_id: 'in_1' });
    expectStructuredContentValid('get_intake_status', result.structuredContent);
  });

  it('get_intake_results', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      intake_id: 'in_1',
      status: 'completed',
      results: { logo: 'https://files.example/logo.png', hero_copy: 'Hello' },
      meta: {
        logo: { type: 'image', status: 'submitted', submitted_at: '2026-01-01T00:00:00Z' },
        hero_copy: { type: 'longtext', status: 'submitted', submitted_at: '2026-01-01T00:00:00Z' },
      },
    }));
    const result = await callGetIntakeResults(config, { intake_id: 'in_1' });
    expectStructuredContentValid('get_intake_results', result.structuredContent);
  });

  it('request_revision', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ status: 'revision_requested', item_key: 'logo' }));
    const result = await callRequestRevision(config, { intake_id: 'in_1', item_key: 'logo', note: 'blurry' });
    expectStructuredContentValid('request_revision', result.structuredContent);
  });

  it('send_chase', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ sent: true }));
    const result = await callSendChase(config, { intake_id: 'in_1' });
    expectStructuredContentValid('send_chase', result.structuredContent);
  });

  it('list_intakes', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      intakes: [{
        intake_id: 'in_1',
        project_name: 'Test',
        client_email: 'client@example.com',
        status: 'sent',
        created_at: '2026-01-01T00:00:00Z',
        portal_url: 'https://p.briefgate.dev/1',
      }],
      total: 1,
    }));
    const result = await callListIntakes(config, {});
    expectStructuredContentValid('list_intakes', result.structuredContent);
  });

  it('add_items', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      intake_id: 'in_1',
      portal_url: 'https://p.briefgate.dev/1',
      status: 'in_progress',
      items: [{ key: 'favicon', status: 'pending' }],
    }));
    const result = await callAddItems(config, {
      intake_id: 'in_1',
      items: [{ key: 'favicon', type: 'image', label: 'Favicon' }],
    });
    expectStructuredContentValid('add_items', result.structuredContent);
  });

  it('update_item', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ item: { key: 'logo', type: 'image', label: 'Logo firmy' } }));
    const result = await callUpdateItem(config, { intake_id: 'in_1', item_key: 'logo', label: 'Logo firmy' });
    expectStructuredContentValid('update_item', result.structuredContent);
  });

  it('update_intake', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ intake_id: 'in_1', due_date: '2026-12-01' }));
    const result = await callUpdateIntake(config, { intake_id: 'in_1', due_date: '2026-12-01' });
    expectStructuredContentValid('update_intake', result.structuredContent);
  });

  it('manage_recipients — add', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ email: 'extra@example.com', added: true }));
    const result = await callManageRecipients(config, { intake_id: 'in_1', action: 'add', email: 'extra@example.com' });
    expectStructuredContentValid('manage_recipients', result.structuredContent);
  });

  it('manage_recipients — reinstate', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ email: 'extra@example.com', bounced_at: null, still_chasing: true }));
    const result = await callManageRecipients(config, { intake_id: 'in_1', action: 'reinstate', email: 'extra@example.com' });
    expectStructuredContentValid('manage_recipients', result.structuredContent);
  });

  it('manage_webhook — create', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      id: 'wh_1',
      url: 'https://example.com/hook',
      events: ['intake.completed'],
      format: 'raw',
      active: true,
      created_at: '2026-01-01T00:00:00Z',
      secret: 'whsec_abc',
    }));
    const result = await callManageWebhook(config, {
      action: 'create',
      url: 'https://example.com/hook',
      events: ['intake.completed'],
    });
    expectStructuredContentValid('manage_webhook', result.structuredContent);
  });

  it('manage_webhook — list', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      webhooks: [{
        id: 'wh_1',
        url: 'https://example.com/hook',
        events: ['intake.completed'],
        format: 'raw',
        active: true,
        created_at: '2026-01-01T00:00:00Z',
      }],
    }));
    const result = await callManageWebhook(config, { action: 'list' });
    expectStructuredContentValid('manage_webhook', result.structuredContent);
  });

  it('manage_webhook — delete', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({ deleted: true }));
    const result = await callManageWebhook(config, { action: 'delete', webhook_id: 'wh_1' });
    expectStructuredContentValid('manage_webhook', result.structuredContent);
  });

  it('list_folders', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(mockOk({
      folders: [{ id: 'fld_1', name: 'Acme', sort_order: 0, intake_count: 2, created_at: '2026-01-01T00:00:00Z' }],
    }));
    const result = await callListFolders(config, {});
    expectStructuredContentValid('list_folders', result.structuredContent);
  });

  it('create_folder', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockOk({ id: 'fld_1', name: 'Acme', sort_order: 0, intake_count: 0, created_at: '2026-01-01T00:00:00Z' }),
    );
    const result = await callCreateFolder(config, { name: 'Acme' });
    expectStructuredContentValid('create_folder', result.structuredContent);
  });
});

describe('outputSchema root', () => {
  // MCP requires outputSchema to be an object schema at the root. Glama's
  // health check rejected all of tools/list when two tools had a bare anyOf.
  it.each(TOOLS.filter((t) => 'outputSchema' in t && t.outputSchema).map((t) => [t.name, t]))(
    '%s declares type "object" at the root',
    (_name, tool) => {
      expect((tool as { outputSchema: { type?: string } }).outputSchema.type).toBe('object');
    },
  );
});

describe('outputSchema openness', () => {
  // A closed schema rejects any field the API adds later, and strict MCP
  // clients then fail the whole tool call (live get_intake_status once
  // returned fields its schema forbade).
  const findClosed = (node: unknown, path: string): string[] => {
    if (!node || typeof node !== 'object') return [];
    const record = node as Record<string, unknown>;
    const here = record['additionalProperties'] === false ? [path] : [];
    return here.concat(Object.entries(record).flatMap(([k, v]) => findClosed(v, `${path}/${k}`)));
  };
  it.each(TOOLS.filter((t) => 'outputSchema' in t && t.outputSchema).map((t) => [t.name, t]))(
    '%s never sets additionalProperties: false',
    (_name, tool) => {
      expect(findClosed((tool as { outputSchema: unknown }).outputSchema, '')).toEqual([]);
    },
  );
});
