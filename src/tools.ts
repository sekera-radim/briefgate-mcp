// Tool definitions, Zod validation, and execute functions for all 15 BriefGate MCP tools.
// TOOLS is the JSON-schema array sent to the MCP client in ListTools.
// executeTool dispatches CallTool requests to typed execute functions.

import { z } from 'zod';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import {
  type BriefGateConfig,
  createIntake,
  listIntakes,
  getIntakeStatus,
  getIntakeResults,
  addItems,
  updateItem,
  updateIntake,
  addRecipient,
  removeRecipient,
  reinstateRecipient,
  requestRevision,
  sendChase,
  listWebhooks,
  createWebhook,
  deleteWebhook,
  listFolders,
  createFolder,
} from './client.js';
import { login, logout } from './login.js';

// ─── Shared Zod schemas (exported for testing) ────────────────────────────────

// Mirrors the server's own pattern (server/src/schemas.ts) so a bad timezone
// is rejected here, in the same shape, instead of only surfacing as a 422
// after the request has already gone out.
const IANA_TZ = /^[A-Za-z]+(?:_[A-Za-z]+)*(?:\/[A-Za-z0-9+_-]+)+$/;

// Types that put material in front of the client (an upload, a decrypted
// secret) — an "owner" item is a private to-do for the account holder and
// never reaches the client portal, so none of these make sense on one.
const OWNER_FORBIDDEN_TYPES = new Set(['file', 'file_list', 'image', 'secret']);

export const itemKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z][a-z0-9_]*$/,
    'Item key must be snake_case: start with a lowercase letter, then letters/digits/underscores (e.g. "logo", "hero_copy", "ga4_id")',
  );

const itemTypeSchema = z.enum([
  'text',
  'longtext',
  'file',
  'file_list',
  'image',
  'color_list',
  'select',
  'multiselect',
  'boolean',
  'url',
  'secret',
  'structured',
  'date',
  'datetime',
]);

// "YYYY-MM-DD" only — no time, no zone. Shared by constraintsSchema's
// min_date/max_date (always this shape, per the contract) and compared as
// plain strings below, which works because the format sorts lexicographically
// the same as chronologically.
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const constraintsSchema = z
  .object({
    formats: z.array(z.string().min(1).max(10)).max(20).optional(),
    min_width: z.number().int().positive().max(20000).optional(),
    min_height: z.number().int().positive().max(20000).optional(),
    max_width: z.number().int().positive().max(20000).optional(),
    max_height: z.number().int().positive().max(20000).optional(),
    // Bounds match the server (server/src/schemas.ts) — without them a value
    // that could never be satisfied (e.g. max_chars over 100k) only failed at
    // the API, after the intake had already been described to the caller.
    max_bytes: z.number().int().positive().max(500 * 1024 * 1024).optional(),
    min_chars: z.number().int().nonnegative().max(100000).optional(),
    max_chars: z.number().int().positive().max(100000).optional(),
    min_count: z.number().int().nonnegative().max(200).optional(),
    max_count: z.number().int().positive().max(200).optional(),
    transparent_background: z.boolean().optional(),
    // date/datetime only; whether that pairing holds is checked in
    // itemDefinitionSchema's superRefine, which has the item's type —
    // constraintsSchema itself does not.
    min_date: z.string().regex(DATE_ONLY, 'Expected YYYY-MM-DD').optional(),
    max_date: z.string().regex(DATE_ONLY, 'Expected YYYY-MM-DD').optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.min_count !== undefined && c.max_count !== undefined && c.min_count > c.max_count) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['min_count'],
        message: 'min_count must not exceed max_count',
      });
    }
    if (c.min_chars !== undefined && c.max_chars !== undefined && c.min_chars > c.max_chars) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['min_chars'],
        message: 'min_chars must not exceed max_chars',
      });
    }
    // Plain string comparison is safe here: both are regex-anchored to
    // "YYYY-MM-DD", which sorts lexicographically the same as chronologically.
    if (c.min_date !== undefined && c.max_date !== undefined && c.min_date > c.max_date) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['min_date'],
        message: 'min_date must not be after max_date',
      });
    }
  })
  .optional();

// Conditional visibility: { item: "<earlier key>", equals: ... } or
// { item: "<earlier key>", in: [...] }. Mirrors the server's own show_if
// schema (server/src/schemas.ts) — see the contract this ships against for
// the full semantics (chaining, hidden-item behaviour, visible/meta output).
const showIfSchema = z
  .object({
    item: itemKeySchema,
    equals: z.union([z.string().min(1).max(200), z.boolean()]).optional(),
    in: z.array(z.string().min(1).max(200)).min(1).max(100).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const hasEquals = v.equals !== undefined;
    const hasIn = v.in !== undefined;
    if (hasEquals === hasIn) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: hasIn ? ['in'] : ['equals'],
        message: 'show_if needs exactly one of `equals` or `in`.',
      });
    }
  });

// Flags a show_if that points FORWARD within the same items array (or at
// itself) — a definite ordering error. A show_if.item that does not match any
// key in this array is left alone: for add_items/update_item it may well name
// an item already on the intake, which only the server can confirm or reject.
function checkShowIfOrdering<T extends { key: string; show_if?: { item: string } }>(
  items: T[],
  ctx: z.RefinementCtx,
): void {
  items.forEach((item, idx) => {
    if (!item.show_if) return;
    const controllerIdx = items.findIndex((it) => it.key === item.show_if!.item);
    if (controllerIdx !== -1 && controllerIdx >= idx) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [idx, 'show_if', 'item'],
        message:
          controllerIdx === idx
            ? 'show_if.item cannot be the item itself.'
            : `show_if.item "${item.show_if!.item}" must be defined earlier in this items array (or already exist on the intake).`,
      });
    }
  });
}

// Every object below is strict, matching the API's own schemas. Zod strips
// unknown keys by default, so a mistyped parameter used to vanish between the
// agent and the request: `send_now: false` (the field is `send`) was dropped
// and the invite went out anyway, with nothing to tell the agent why. The API
// answers 422 for the same input, so failing here is the same contract, just
// reported before the request leaves.
const itemOptionSchema = z
  .object({
    value: z.string().min(1).max(200),
    label: z.string().min(1).max(200),
  })
  .strict();

export const itemDefinitionSchema = z
  .object({
    key: itemKeySchema,
    type: itemTypeSchema,
    assignee: z.enum(['client', 'owner']).default('client'),
    label: z.string().min(1).max(200),
    help: z.string().max(1000).optional(),
    required: z.boolean().default(true),
    constraints: constraintsSchema,
    schema: z.record(z.unknown()).optional(),
    options: z.array(itemOptionSchema).max(100).optional(),
    pattern: z.string().max(300).optional(),
    // The answer you are proceeding on for a decision you cannot make yourself.
    proposed: z
      .object({
        value: z.union([z.string().min(1).max(200), z.array(z.string().min(1).max(200)).max(100)]),
        rationale: z.string().max(1000).optional(),
      })
      .strict()
      .optional(),
    show_if: showIfSchema.optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.type === 'multiselect' && (!item.options || item.options.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['options'],
        message: 'type=multiselect requires a non-empty options array',
      });
    }
    if (item.proposed && item.assignee !== 'owner') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proposed'],
        message: 'proposed is only for assignee=owner decisions — a client item is answered by the client',
      });
    }
    if (item.proposed && item.type !== 'select' && item.type !== 'multiselect') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proposed'],
        message: `proposed needs type=select or type=multiselect, not ${item.type}`,
      });
    }
    if (item.type === 'select' && (!item.options || item.options.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['options'],
        message: 'type=select requires a non-empty options array',
      });
    }
    if (item.type === 'structured' && !item.schema) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['schema'],
        message: 'type=structured requires a JSON Schema object in `schema`',
      });
    }
    if (item.assignee === 'owner' && OWNER_FORBIDDEN_TYPES.has(item.type)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['assignee'],
        message: `assignee=owner cannot use type=${item.type}; owner items are ticked off, not uploaded to`,
      });
    }
    if (
      item.constraints &&
      (item.constraints.min_date !== undefined || item.constraints.max_date !== undefined) &&
      item.type !== 'date' &&
      item.type !== 'datetime'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['constraints'],
        message: `min_date/max_date are only valid for type=date or type=datetime, not ${item.type}`,
      });
    }
    if (item.show_if && item.assignee !== 'client') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['show_if'],
        message: 'show_if is only for assignee=client items — an owner item is never shown to the client.',
      });
    }
  });

const clientSchema = z
  .object({
    email: z.string().email().max(320),
    // Required, and validated here rather than left to the server's 422: every
    // email opens by addressing the client by name, so an agent that omits it
    // should be told which field to fill in, not handed an HTTP error.
    name: z
      .string()
      .trim()
      .min(1, "Client name is required — every email opens by addressing them.")
      .max(200),
    language: z.enum(['cs', 'sk', 'pl', 'de', 'es', 'en']).optional(),
    timezone: z.string().regex(IANA_TZ, 'Expected an IANA timezone like Europe/Prague').optional(),
    phone: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/, 'Phone must be E.164 format, e.g. +420601123456')
      .optional(),
    // Other people at the client who get the same link and the same reminders.
    also_notify: z
      .array(
        z
          .object({
            email: z.string().email().max(320),
            name: z.string().trim().min(1).max(200).optional(),
          })
          .strict(),
      )
      .max(4)
      .optional(),
  })
  .strict()
  .superRefine((client, ctx) => {
    // Catches a duplicate against the primary client too, not just among
    // also_notify entries — the server rejects it either way, and each extra
    // address multiplies what one send_chase puts on somebody's doorstep.
    const seen = new Set([client.email.trim().toLowerCase()]);
    for (const [i, extra] of (client.also_notify ?? []).entries()) {
      const key = extra.email.trim().toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['also_notify', i, 'email'],
          message: 'This address is already on the intake — one invitation each.',
        });
      }
      seen.add(key);
    }
  });

const brandingSchema = z
  .object({
    logo_url: z.string().url().optional(),
    accent_color: z
      .string()
      .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, 'Expected a hex color like #1B2A4A')
      .optional(),
    sender_name: z.string().min(1).max(100).optional(),
      reply_to: z.string().email().optional(),
  })
  .strict();

const updateItemSchema = z
  .object({
    intake_id: z.string().min(1),
    item_key: itemKeySchema,
    type: itemTypeSchema.optional(),
    label: z.string().min(1).max(200).optional(),
    help: z.string().max(1000).nullable().optional(),
    required: z.boolean().optional(),
    constraints: constraintsSchema.unwrap().nullable().optional(),
    options: z.array(itemOptionSchema).max(100).nullable().optional(),
    pattern: z.string().max(300).nullable().optional(),
    // null clears the condition; the server is the authority on whether a
    // non-null `item` resolves, since it may be any item already on the
    // intake, not just one visible to this client.
    show_if: showIfSchema.nullable().optional(),
    discard_submitted_value: z.boolean().optional(),
  })
  .strict()
  .refine(
    v => Object.keys(v).some(k => !['intake_id', 'item_key', 'discard_submitted_value'].includes(k)),
    {
      message:
        'Provide at least one field to change (type, label, help, required, constraints, options, pattern, show_if).',
    },
  );

// Deliberately does not accept `email` — the portal link and magic token are
// bound to the primary client's address, so changing it here would silently
// break both. An address is added, removed, or reinstated instead, through
// manage_recipients.
const updateIntakeClientSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    phone: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/, 'Phone must be E.164 format, e.g. +420601123456')
      .nullable()
      .optional(),
    language: z.enum(['cs', 'sk', 'pl', 'de', 'es', 'en']).optional(),
    timezone: z.string().regex(IANA_TZ, 'Expected an IANA timezone like Europe/Prague').optional(),
  })
  .strict()
  .refine(v => Object.keys(v).length > 0, {
    message: 'client was given but has no fields to change (name, phone, language, timezone).',
  });

const updateIntakeSchema = z
  .object({
    intake_id: z.string().min(1),
    owner_note: z.string().max(5000).nullable().optional(),
    project_name: z.string().min(1).max(200).optional(),
    due_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
      .nullable()
      .optional(),
    chase_schedule: z.enum(['default', 'gentle', 'aggressive', 'custom', 'off']).optional(),
    chase_interval: z.number().int().min(1).optional(),
    chase_interval_unit: z.enum(['minutes', 'hours', 'days']).optional(),
    chase_at_time: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected a 24-hour local time like "07:00"')
      .nullable()
      .optional(),
    max_reminders: z.union([z.number().int().min(1).max(1000), z.literal('unlimited')]).optional(),
    respect_quiet_hours: z.boolean().optional(),
    client: updateIntakeClientSchema.optional(),
    folder_id: z.string().min(1).nullable().optional(),
    client_brief: z.string().max(5000).nullable().optional(),
  })
  .strict()
  .refine(
    v => Object.keys(v).some(k => k !== 'intake_id'),
    {
      message:
        'Provide at least one field to change (owner_note, project_name, due_date, chase_schedule, ' +
        'chase_interval, chase_interval_unit, chase_at_time, max_reminders, respect_quiet_hours, client, ' +
        'folder_id, client_brief).',
    },
  );

const manageRecipientsSchema = z
  .object({
    intake_id: z.string().min(1),
    action: z.enum(['add', 'remove', 'reinstate']),
    email: z.string().email().max(320),
    name: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const createFolderSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
  })
  .strict();

const defineIntakeSchema = z
  .object({
    project_name: z.string().min(1).max(200),
    client: clientSchema,
    due_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
      .optional(),
    branding: brandingSchema.optional(),
    chase_schedule: z.enum(['default', 'gentle', 'aggressive', 'custom', 'off']).optional(),
    chase_interval: z.number().int().min(1).optional(),
    chase_interval_unit: z.enum(['minutes', 'hours', 'days']).optional(),
    respect_quiet_hours: z.boolean().optional(),
    max_reminders: z.union([z.number().int().min(1).max(1000), z.literal('unlimited')]).optional(),
    chase_at_time: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected a 24-hour local time like "07:00"')
      .optional(),
    email_copy: z
      .object({
        invite_subject: z.string().min(1).max(200).optional(),
        invite_intro: z.string().min(1).max(600).optional(),
        reminder_subject: z.string().min(1).max(200).optional(),
        reminder_intro: z.string().min(1).max(600).optional(),
      })
      .strict()
      .optional(),
    items: z.array(itemDefinitionSchema).min(1).max(100),
    client_brief: z.string().max(5000).optional(),
    template: z.string().max(100).optional(),
    auto_approve_hours: z.number().int().min(0).max(720).optional(),
    retention: z
      .object({
        mode: z.enum(['days', 'on_delivery']).optional(),
        days: z.number().int().min(1).max(3650).optional(),
        anonymize: z.boolean().optional(),
      })
      .strict()
      .optional(),
      send: z.boolean().optional(),
      folder_id: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((v, ctx) => checkShowIfOrdering(v.items, ctx));

// ─── MCP tool definitions (JSON schema, sent to the MCP client) ───────────────
//
// Every tool carries a title and annotations. A client uses readOnlyHint to
// decide what it may call without asking, and destructiveHint to decide what it
// must ask about first — so an annotation that flatters a tool is worse than
// none at all. get_intake_results is the one worth reading twice: it sounds like
// a read and is not one.

// Shared input-schema fragment for an item's show_if, used identically by
// define_intake and add_items (update_item adds its own nullable variant,
// since there `show_if: null` clears the condition).
const SHOW_IF_PROPERTY_SCHEMA = {
  type: 'object' as const,
  description:
    'Hide this item from the client unless an earlier item\'s answer matches. Exactly one of `equals` ' +
    '(string, or boolean for a controlling type=boolean item) or `in` (array of option values) is given. ' +
    'A hidden item is never required, never chased, excluded from `missing` and from the submitted/total ' +
    'count, and reads back as null with meta.<key>.visible=false — nothing already submitted is deleted. ' +
    'Chains are fine (A controls B controls C); a controller that is itself hidden hides everything it controls.',
  properties: {
    item: { type: 'string', description: 'Key of the controlling item — must be defined earlier in this list.' },
    equals: {
      description: 'Show when the controlling item\'s value equals this (string for select, boolean for boolean).',
    },
    in: {
      type: 'array',
      items: { type: 'string' },
      description: 'Show when the controlling item\'s value is one of these (select/multiselect only).',
    },
  },
  required: ['item'],
};

// Shared output-schema fragments, reused wherever more than one tool returns
// the same shape verbatim (define_intake and add_items both echo FollowUpAdvice
// from client.ts; manage_webhook's "list" branch and get_intake_status's item
// list follow other client.ts types the same way).
const FOLLOW_UP_SCHEMA = {
  type: 'object' as const,
  description:
    'How to learn this intake is done — present unless a webhook already covers it. Mirrors FollowUpAdvice in client.ts.',
  properties: {
    recommended: { type: 'string', enum: ['webhook', 'schedule'] },
    reason: { type: 'string' },
    webhook: {
      type: 'object',
      properties: {
        active_endpoints: { type: 'number' },
        events: { type: 'array', items: { type: 'string' } },
        register_with: { type: 'string' },
      },
    },
    schedule: {
      type: 'object',
      properties: {
        check_with: { type: 'string' },
        every_hours: { type: 'number' },
        until: { type: 'string' },
      },
    },
  },
};

const WEBHOOK_ENDPOINT_SCHEMA_PROPERTIES = {
  id: { type: 'string' },
  url: { type: 'string' },
  events: { type: 'array', items: { type: 'string' } },
  format: { type: 'string' },
  active: { type: 'boolean' },
  created_at: { type: 'string' },
} as const;

// Output schemas describe the documented shape of each result without closing
// it: no additionalProperties: false, nullable timestamps, and no required
// fields on write tools. Strict MCP clients validate structuredContent against
// outputSchema and reject the whole call on a mismatch, and the API adds fields
// over time — a closed schema turned every such addition into a broken tool.
export const TOOLS = [
  {
    name: 'define_intake',
    title: 'Create client intake',
    // Creates an intake and emails the client. Idempotent: the package derives a stable key from the arguments, so a retried call returns the original intake rather than sending a second invitation.
    annotations: {
      title: 'Create client intake',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Create a new client intake request — a branded portal where the client submits logos, copy, files, credentials, and other assets. BriefGate sends the invite email and chases the client automatically until all items are collected.

Call this once at the start of a project, after you know what assets you need. Returns { intake_id, portal_url, status, follow_up }. Save intake_id — you need it for all follow-up calls.

If the response carries invitation_sent: false, the client was NOT emailed: an invitation limit was hit (30 per hour on every plan; 10 per UTC day on the Free plan) and the intake was kept as a draft. Say so instead of reporting the client as contacted — note explains how to send it later.

The server cannot notify this conversation when the client finishes (MCP is request/response), so the returned follow_up block describes how completion will be learned:

- follow_up.recommended = "webhook" — the account has an active webhook endpoint; completion events are delivered there.
- follow_up.recommended = "schedule" — no endpoint is registered. follow_up.schedule gives the cadence for checking with get_intake_status (every_hours) and the date to stop (until). An account that runs a public HTTPS service can register an endpoint with manage_webhook instead.

Example:
{
  "project_name": "Website for John Finance",
  "client": { "email": "john@example.com", "name": "John", "language": "cs" },
  "due_date": "2026-08-15",
  "branding": { "accent_color": "#1B2A4A", "sender_name": "Radim" },
  "items": [
    { "key": "logo", "type": "image", "label": "Company logo",
      "constraints": { "formats": ["svg","png"], "min_width": 512 } },
    { "key": "hero_copy", "type": "longtext", "label": "Homepage headline (2–3 sentences)",
      "constraints": { "max_chars": 400 } },
    { "key": "wp_admin", "type": "secret", "label": "WordPress admin credentials" },
    { "key": "photos", "type": "file_list", "label": "Photos (5–10 images)",
      "constraints": { "formats": ["jpg","png","heic"], "min_count": 5, "max_count": 15 } }
  ]
}

Item types: text, longtext, file, file_list, image, color_list, select (one of options[]), multiselect (several of options[]; min_count/max_count in constraints), boolean, url, secret (encrypted; the value is shown only on the first retrieval), structured (requires schema with JSON Schema), date (value "YYYY-MM-DD"; optional constraints.min_date/max_date, inclusive), datetime (value ISO 8601 with a UTC offset, e.g. "2026-12-12T14:30:00+01:00"; a bare time without an offset is rejected; min_date/max_date compare against its date part).

show_if on an item hides it from the client unless an earlier item's answer matches — e.g. { item: "approval", equals: "changes" } or { item: "has_domain", equals: true }, or { item: "reason", in: ["changes", "no"] } for several values. Chains are fine. A hidden item is not required, not chased, excluded from progress and from "missing"; get_intake_results returns it as null with meta.<key>.visible=false.

DECISIONS — questions for the account holder, not the client. An item with assignee="owner" and type select/multiselect is a question only the account holder can answer ("does the discounted plan cost 19 or 29?"). It can carry an optional "proposed" answer, e.g. proposed = { value: "19", rationale: "matches the competitor we benchmarked" }, which is stored separately from the account holder's answer and clearly labelled as a proposal.

get_intake_results returns the current answer with meta.<key>.decided_by: "owner" when the account holder answered in the dashboard, "agent_proposal" while only the proposal exists. A proposal cannot be confirmed through this API; only the account holder answers it.

The client can also write a free-text note on any item, returned as meta.<key>.client_note — read it, it often qualifies the answer ("yes, but only until March").
Item keys must be snake_case (e.g. "logo", "hero_copy", "ga4_id") — they become property names in get_intake_results.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        project_name: {
          type: 'string',
          description: 'Human-readable project name shown in the invite email and portal heading.',
        },
        client: {
          type: 'object',
          description: 'Client contact details.',
          properties: {
            email: { type: 'string', description: 'Client email address (required).' },
            name: {
              type: 'string',
              description:
                'Client name (required). Every email opens by addressing them by name, ' +
                'so a blank one sends "Hello," to someone being asked for their admin password.',
            },
            language: {
              type: 'string',
              enum: ['cs', 'sk', 'pl', 'de', 'es', 'en'],
              description:
                'Portal and email language: cs, sk, pl, de, es, en. ' +
                "Omit it and the account's default language is used, falling back to English.",
            },
            timezone: {
              type: 'string',
              description: 'IANA timezone (e.g. Europe/Prague) for quiet-hours scheduling.',
            },
            phone: {
              type: 'string',
              description: 'E.164 phone number (e.g. +420601123456) — required for SMS reminders.',
            },
            also_notify: {
              type: 'array',
              description:
                'Other people who should receive the same invitation and the same reminders, through the ' +
                'same portal link — two directors of one company, say, where it does not matter which of ' +
                'them supplies the material. Each address gets its own message (nobody sees the others) ' +
                'and its own bounce state, so one dead address does not stop the rest being chased. ' +
                'At most 4, on top of the primary client.',
              items: {
                type: 'object',
                properties: {
                  email: { type: 'string', description: 'Their email address.' },
                  name: { type: 'string', description: 'Their name, used to address their copy.' },
                },
                required: ['email'],
              },
            },
          },
          required: ['email', 'name'],
        },
        due_date: {
          type: 'string',
          description: 'Deadline in YYYY-MM-DD format. Shown in the portal and used to escalate chase cadence.',
        },
        branding: {
          type: 'object',
          description:
            'Override account-level branding for this intake. logo_url, accent_color and sender_name are custom branding ' +
            '(Solo plan and up): on the Free plan they are accepted and stored but not used, and the email and portal ' +
            "show a built-in sender name with the account owner's address instead.",
          properties: {
            logo_url: { type: 'string', description: 'https URL of your logo (shown in portal header).' },
            accent_color: { type: 'string', description: 'Hex accent color, e.g. #1B2A4A.' },
            sender_name: {
              type: 'string',
              description:
                'Name shown as email sender, e.g. "Radim". No links, web addresses or email addresses — those are rejected. Solo plan and up.',
            },
            reply_to: { type: 'string', description: 'Reply-to email address.' },
          },
        },
        chase_schedule: {
          type: 'string',
          enum: ['default', 'gentle', 'aggressive', 'custom', 'off'],
          description:
            'Automated reminder cadence. default=T+2d,T+5d,T+9d,weekly. gentle=T+3d,T+8d,biweekly. aggressive=T+1d,T+3d,T+5d,every-other-day. custom=every chase_interval chase_interval_unit. off=no auto reminders.',
        },
        chase_interval: {
          type: 'integer',
          minimum: 1,
          description:
            'How often to remind, only with chase_schedule="custom". Pair with chase_interval_unit. ' +
            'Defaults to every 3 days when omitted. The interval must work out to at least 5 minutes and at most 90 days.',
        },
        chase_interval_unit: {
          type: 'string',
          enum: ['minutes', 'hours', 'days'],
          description: 'Unit for chase_interval. Defaults to "days".',
        },
        respect_quiet_hours: {
          type: 'boolean',
          description:
            "Hold reminders to the client's 08:00-19:00 local window (default true). " +
            'A cadence of minutes or hours pauses overnight and resumes in the morning; set false to send around the clock.',
        },
        max_reminders: {
          description:
            'Reminders to send before the intake is marked stalled and handed back to you (default 3). ' +
            'An integer from 1 to 1000, or the string "unlimited" to keep reminding until the client finishes. ' +
            'Raise it for a rapid cadence, which would otherwise exhaust three attempts in minutes. ' +
            'A bounce or spam complaint always cancels the remaining reminders, whatever this is set to.',
          oneOf: [
            { type: 'integer', minimum: 1, maximum: 1000 },
            { type: 'string', enum: ['unlimited'] },
          ],
        },
        email_copy: {
          type: 'object',
          description:
            'Your own subject and intro lines, overriding the built-in translation for this intake. ' +
            'Placeholders: {sender}, {project}, {client}, {count}, {minutes}, {due}. ' +
            'An unknown placeholder is rejected rather than rendered literally to the client. ' +
            'No links, web addresses or email addresses in any line — those are rejected; the portal button is the only link in the email. ' +
            'Part of custom branding (Solo plan and up): on the Free plan the lines are stored but the built-in wording is sent. ' +
            'Layout, button and footer stay as they are.',
          properties: {
            invite_subject: { type: 'string', maxLength: 200 },
            invite_intro: { type: 'string', maxLength: 600 },
            reminder_subject: { type: 'string', maxLength: 200 },
            reminder_intro: { type: 'string', maxLength: 600 },
          },
        },
        chase_at_time: {
          type: 'string',
          description:
            'Local time of day to send reminders at, "HH:MM" in the client\'s timezone (e.g. "07:00"). ' +
            'Anchors the cadence to a clock time instead of counting from the invite, and needs an interval ' +
            'measured in whole days. Naming a time deliberately overrides quiet hours, so "07:00" stays 07:00.',
        },
        items: {
          type: 'array',
          description: 'List of assets to collect. Each item has key, type, label, and optional constraints.',
          items: {
            type: 'object',
            properties: {
              key: {
                type: 'string',
                description:
                  'snake_case identifier (e.g. "logo", "hero_copy"). Becomes the property name in get_intake_results output.',
              },
              type: {
                type: 'string',
                enum: [
                  'text',
                  'longtext',
                  'file',
                  'file_list',
                  'image',
                  'color_list',
                  'select',
                  'multiselect',
                  'boolean',
                  'url',
                  'secret',
                  'structured',
                  'date',
                  'datetime',
                ],
              },
              assignee: {
                type: 'string',
                enum: ['client', 'owner'],
                description:
                  'Who owes this. "client" (the default) is something the client fills in through the portal. ' +
                  '"owner" is a private to-do for the account holder, e.g. "call the client": it never appears ' +
                  'in the client portal, is never mentioned in a reminder, and never holds up completion of the ' +
                  'intake. Use type "boolean" for a plain tick-off task. Owner items cannot use type file, ' +
                  'file_list, image or secret.',
              },
              label: { type: 'string', description: 'Human-readable label shown to the client.' },
              help: { type: 'string', description: 'Additional instructions shown below the label.' },
              required: { type: 'boolean', description: 'Whether the client must fill this in. Default: true.' },
              constraints: {
                type: 'object',
                description:
                  'Type-specific constraints: formats, min_width/min_height (image), min_chars/max_chars (text), ' +
                  'min_count/max_count (file_list), min_date/max_date (date/datetime, "YYYY-MM-DD", inclusive).',
              },
              schema: {
                type: 'object',
                description: 'JSON Schema for type=structured. Required when type=structured.',
              },
              options: {
                type: 'array',
                description:
                  'Dropdown options for type=select. Required when type=select. Each item: { value, label }.',
                items: {
                  type: 'object',
                  properties: {
                    value: { type: 'string' },
                    label: { type: 'string' },
                  },
                  required: ['value', 'label'],
                },
              },
              pattern: { type: 'string', description: 'Regex pattern for type=text validation (e.g. "^G-[A-Z0-9]+$").' },
              show_if: SHOW_IF_PROPERTY_SCHEMA,
            },
            required: ['key', 'type', 'label'],
          },
          minItems: 1,
          maxItems: 100,
        },
        client_brief: {
          type: 'string',
          maxLength: 5000,
          description:
            'Free-text brief shown to the client at the top of the portal, above the requested items — ' +
            'information from you to them: an offer, instructions, or context for why you are asking for ' +
            'these items. Up to 5000 characters. Documents attached to the brief go through the REST endpoint ' +
            'POST /v1/intakes/:id/brief/files (dashboard or REST — not available through this MCP tool set).',
        },
        template: {
          type: 'string',
          description: 'Template slug to pre-populate items (e.g. "restaurant-website", "consulting-firm").',
        },
        auto_approve_hours: {
          type: 'number',
          description:
            'Hours after submission before an item is auto-approved without agent review. Default: 72. Set to 0 to require explicit approval.',
        },
        retention: {
          type: 'object',
          description:
            'How long BriefGate keeps this intake after it is finished. Default: purged 90 days after the client completes. ' +
            'Use mode "on_delivery" when the intake holds anything sensitive (credentials, personal photos): the contents are ' +
            'then removed shortly after YOU collect them with get_intake_results, because at that point you already have the ' +
            'files and there is no reason for a copy to sit on our server. An intake you never collect still expires on the ' +
            'day count, so this can only ever delete data earlier, never later. ' +
            'Example: { "mode": "on_delivery" } — or { "mode": "days", "days": 7 } to just shorten the window.',
          properties: {
            mode: {
              type: 'string',
              enum: ['days', 'on_delivery'],
              description:
                '"days" (default): purge N days after the client finishes. "on_delivery": purge ~24h after you collect the results.',
            },
            days: {
              type: 'number',
              description: 'Days to keep after completion. Only valid with mode "days". Defaults to the account setting (90).',
            },
            anonymize: {
              type: 'boolean',
              description:
                'Default true: keep the project record (name, item labels, statuses, dates) and delete everything belonging to ' +
                'the client — files, secrets, submitted values, email, name, phone, and the portal link. Set false to delete the ' +
                'whole intake including its history.',
            },
          },
        },
        send: {
          type: 'boolean',
          description:
            'Whether to send the invite email immediately. Default: true. Set to false to create a draft and call /v1/intakes/:id/send later.',
        },
        folder_id: {
          type: 'string',
          description:
            'Put this intake in an existing folder from list_folders instead of leaving it unfiled. ' +
            'Folders group intakes by client or project — reuse one for a returning client rather than ' +
            'creating a duplicate with create_folder.',
        },
      },
      required: ['project_name', 'client', 'items'],
    },
    // Trimmed to exactly what callDefineIntake returns (see the JSON.stringify
    // call in that function) — the raw API response (IntakeCreated in
    // client.ts) also carries `items`, but that field is deliberately dropped
    // before it reaches the caller, so it does not belong in the contract here.
    outputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: { type: 'string' },
        portal_url: { type: 'string' },
        status: { type: 'string', enum: ['draft', 'sent', 'in_progress', 'completed', 'archived'] },
        follow_up: FOLLOW_UP_SCHEMA,
        invitation_sent: {
          type: 'boolean',
          description:
            'Present, and false, only when an invitation limit was hit: the intake exists as a draft and the client was NOT emailed.',
        },
        note: {
          type: 'string',
          description: 'Comes with invitation_sent: false — which limit was hit and how to send the draft later.',
        },
        notices: {
          type: 'array',
          description: 'Cadence caveats, present only when chase_schedule="custom" makes them relevant.',
          items: { type: 'string' },
        },
      },
    },
  },

  {
    name: 'get_intake_status',
    title: 'Check intake progress',
    // Reads only.
    annotations: {
      title: 'Check intake progress',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Check the completion status of a client intake — which items are submitted, pending, or need revision; the history of automated chase emails sent; and when the client last opened the portal.

Use this to decide whether to send a manual reminder (send_chase), request a revision (request_revision), or fetch results (get_intake_results). Returns per-item status and chase history.

An item with a show_if condition also carries show_if and visible — a hidden item (visible: false) is not required and is excluded from progress. An item the client wrote a note on carries client_note (string | null) — read it, it often qualifies the answer ("yes, but only until March").

This is also the call a scheduled check should make when no webhook is registered — see follow_up in the define_intake response for the cadence. When status becomes "completed", fetch the results with get_intake_results and carry on with the work that was waiting on them.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: {
          type: 'string',
          description: 'Intake ID returned by define_intake (e.g. "in_8f3k").',
        },
      },
      required: ['intake_id'],
    },
    // Mirrors IntakeStatusResult in client.ts, which callGetIntakeStatus
    // returns unmodified.
    outputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: { type: 'string' },
        status: { type: 'string', enum: ['draft', 'sent', 'in_progress', 'completed', 'archived'] },
        progress: {
          type: 'object',
          properties: {
            submitted: { type: 'number' },
            total: { type: 'number' },
          },
          required: ['submitted', 'total'],
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'submitted', 'needs_revision', 'approved'] },
              submitted_at: { type: ['string', 'null'] },
              label: { type: 'string' },
              show_if: { ...SHOW_IF_PROPERTY_SCHEMA, description: 'Only present on an item that has a show_if condition.' },
              visible: { type: 'boolean', description: 'Only present on an item that has a show_if condition.' },
              client_note: {
                type: ['string', 'null'],
                description: "A note the client wrote about this item, if any — often qualifies the answer.",
              },
            },
            required: ['key', 'status', 'label'],
          },
        },
        chases: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              channel: { type: 'string' },
              sent_at: { type: ['string', 'null'] },
              status: { type: 'string' },
              attempt_no: { type: 'number' },
            },
            required: ['channel', 'status', 'attempt_no'],
          },
        },
        client_last_seen: { type: ['string', 'null'] },
        due_date: { type: ['string', 'null'] },
        client_brief: { type: 'string', description: 'The brief shown to the client above the requested items, if one is set.' },
      },
      required: ['status', 'progress', 'items', 'chases'],
    },
  },

  {
    name: 'get_intake_results',
    title: 'Collect intake results',
    // Not read-only, despite the name. A secret item is released exactly ONCE — this call burns it, and a later call returns the time of the reveal instead of the value. On an intake with retention.mode "on_delivery" it also starts the clock that deletes the contents about 24 hours later. Both are irreversible, so this is a destructive read.
    annotations: {
      title: 'Collect intake results',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Retrieve the typed submitted values from a client intake.

Files are returned as signed download URLs that expire after 24 hours.

Secrets (type=secret, e.g. passwords, API keys) are decrypted and included only in the first retrieval. Later calls return first_reveal: false in meta and omit the value, so the user should be ready to receive a secret before this tool is called on an intake that contains one.

Use only_new=true to get only items submitted since the last call (useful in webhook-driven workflows). Use include_pending=true to also return partially filled items.

Returns { results: { <key>: <typed value> }, meta: { <key>: { type, status, submitted_at, first_reveal? } } }.

For a DECISION item (assignee=owner, type select/multiselect), results holds the current answer and meta.<key>.decided_by is "owner" (answered by the account holder) or "agent_proposal" (only a proposal exists). Proposals are returned even without include_pending. A proposal does not bump revision, so only_new returns decisions the account holder has answered or changed since the last call.

An item with a show_if condition that is currently hidden has results.<key> = null and meta.<key> = { ..., show_if, visible: false } — this is not "not yet answered", it means the condition is not met. A client note on an item is meta.<key>.client_note (string | null); a new or changed note bumps revision, so only_new=true picks it up too. Read notes — they often qualify the answer ("yes, but only until March").`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: {
          type: 'string',
          description: 'Intake ID returned by define_intake.',
        },
        only_new: {
          type: 'boolean',
          description:
            'Return only items submitted or updated since the previous get_intake_results call. Default: false.',
        },
        include_pending: {
          type: 'boolean',
          description: 'Include items not yet submitted (useful for partial progress checks). Default: false.',
        },
      },
      required: ['intake_id'],
    },
    // Mirrors IntakeResults in client.ts. `results` and `meta` are genuinely
    // dynamic-key maps — keyed by whatever item keys this particular intake
    // defined, which vary per intake and per caller — so they are modeled as
    // maps (additionalProperties) rather than enumerated properties. `results`
    // values also vary in TYPE by item type (string, boolean, array, or a
    // nested object for type=structured), so it stays fully open.
    outputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: { type: 'string' },
        status: { type: 'string', enum: ['draft', 'sent', 'in_progress', 'completed', 'archived'] },
        results: {
          type: 'object',
          description: "Keyed by this intake's own item keys. A value's shape depends on that item's type.",
          additionalProperties: true,
        },
        meta: {
          type: 'object',
          description: 'Keyed the same as results.',
          additionalProperties: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: [
                  'text', 'longtext', 'file', 'file_list', 'image', 'color_list', 'select',
                  'multiselect', 'boolean', 'url', 'secret', 'structured', 'date', 'datetime',
                ],
              },
              status: { type: 'string', enum: ['pending', 'submitted', 'needs_revision', 'approved'] },
              submitted_at: { type: ['string', 'null'] },
              show_if: { ...SHOW_IF_PROPERTY_SCHEMA, description: 'Only present on an item that has a show_if condition.' },
              visible: {
                type: 'boolean',
                description:
                  'Only present on an item that has a show_if condition; false means results.<key> is null because the condition is not met.',
              },
              client_note: {
                type: ['string', 'null'],
                description: "A note the client wrote about this item, if any — often qualifies the answer.",
              },
              first_reveal: {
                type: 'boolean',
                description: 'Only present for type=secret: true on the call that reveals the plaintext value, false after.',
              },
              decided_by: {
                type: 'string',
                enum: ['owner', 'agent_proposal'],
                description: 'Only present for an assignee=owner decision item.',
              },
            },
            required: ['type', 'status'],
            // Loose rather than false: the fields above are the ones this
            // client's IntakeResults type documents, but the API is not
            // contractually limited to exactly them.
            additionalProperties: true,
          },
        },
      },
      required: ['intake_id', 'status', 'results', 'meta'],
    },
  },

  {
    name: 'request_revision',
    title: 'Request a revision',
    // Sends the client back to an item they had already submitted, and emails them about it.
    annotations: {
      title: 'Request a revision',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Ask the client to resubmit a specific item with a note explaining what is wrong.

Use this after reviewing get_intake_results and finding an item that does not meet requirements — for example a blurry logo, copy that is too long, or a broken URL. The client is notified automatically and the item status moves to needs_revision.

Returns { status: "revision_requested", item_key }.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: {
          type: 'string',
          description: 'Intake ID returned by define_intake.',
        },
        item_key: {
          type: 'string',
          description: 'The key of the item to revise (e.g. "logo", "hero_copy").',
        },
        note: {
          type: 'string',
          description:
            'Plain-language explanation shown to the client (e.g. "Logo is blurry — we need at least 512 px wide in SVG or PNG with a transparent background").',
        },
      },
      required: ['intake_id', 'item_key', 'note'],
    },
    // Mirrors what requestRevision (client.ts) returns; the API's only status
    // value for this route is "revision_requested".
    outputSchema: {
      type: 'object' as const,
      properties: {
        status: { type: 'string', enum: ['revision_requested'] },
        item_key: { type: 'string' },
      },
    },
  },

  {
    name: 'send_chase',
    title: 'Send a reminder',
    // Sends an email or SMS to the client. Nothing can unsend it, but it destroys no state.
    annotations: {
      title: 'Send a reminder',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Send a manual reminder to the client outside the automatic schedule.

Use when a deadline is approaching and the client has not responded to automatic reminders, or when you want to send an SMS after email attempts have failed. The automatic chase schedule continues after this call — this is an extra nudge, not a replacement.

Returns { sent: true }.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: {
          type: 'string',
          description: 'Intake ID returned by define_intake.',
        },
        channel: {
          type: 'string',
          enum: ['email'],
          description: 'Delivery channel. Email is the only one offered.',
        },
      },
      required: ['intake_id'],
    },
    // sendChase (client.ts) has exactly one success shape: { sent: true }.
    outputSchema: {
      type: 'object' as const,
      properties: { sent: { type: 'boolean', enum: [true] } },
    },
  },

  {
    name: 'list_intakes',
    title: 'List intakes',
    // Reads only.
    annotations: {
      title: 'List intakes',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `List all intakes in your account, optionally filtered by status, client email, folder, or a text search.

Use this to get an overview of active projects, find a specific intake by the client's email when you have lost the intake_id, check how many intakes are currently in progress, or see what's in a folder from list_folders.

Returns { intakes: [...], total } where each intake includes intake_id, project_name, status, created_at, due_date, folder_id, and portal_url.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        status: {
          type: 'string',
          enum: ['draft', 'sent', 'in_progress', 'completed', 'archived'],
          description: 'Filter by intake status. Omit to return all.',
        },
        client_email: {
          type: 'string',
          description: 'Filter by client email address.',
        },
        folder_id: {
          type: 'string',
          description:
            'Filter by folder, using an id from list_folders. Pass the literal string "none" to see only ' +
            'intakes that are not in any folder.',
        },
        q: {
          type: 'string',
          description: 'Free-text search: matches a substring of project name, client name, or client email.',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results (1–100). Default: 20.',
        },
        offset: {
          type: 'number',
          description: 'Pagination offset. Default: 0.',
        },
      },
      required: [],
    },
    // Mirrors IntakeList / IntakeListItem in client.ts.
    outputSchema: {
      type: 'object' as const,
      properties: {
        intakes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              intake_id: { type: 'string' },
              project_name: { type: 'string' },
              client_email: { type: 'string' },
              status: { type: 'string', enum: ['draft', 'sent', 'in_progress', 'completed', 'archived'] },
              created_at: { type: ['string', 'null'] },
              due_date: { type: ['string', 'null'] },
              portal_url: { type: 'string' },
              folder_id: { type: ['string', 'null'] },
            },
            required: ['intake_id', 'project_name', 'status', 'created_at', 'portal_url'],
          },
        },
        total: { type: 'number' },
      },
      required: ['intakes', 'total'],
    },
  },

  {
    name: 'add_items',
    title: 'Add items to an intake',
    // Adds to an existing intake and notifies the client. Purely additive.
    annotations: {
      title: 'Add items to an intake',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Add new items to an already-sent intake — for example, when you realise mid-project that you also need a favicon, social media assets, or additional credentials.

The client is notified about the new items. Existing items and their submitted values are not affected. Returns the updated intake object.

Items must follow the same key/type/label rules as define_intake (snake_case keys, type-specific constraints, including date/datetime and show_if). A new item's show_if may point at an item already on the intake, not just at another item in this same call.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: {
          type: 'string',
          description: 'Intake ID returned by define_intake.',
        },
        items: {
          type: 'array',
          description: 'New items to add. Same schema as define_intake items.',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'snake_case key, unique within the intake.' },
              type: {
                type: 'string',
                enum: [
                  'text', 'longtext', 'file', 'file_list', 'image', 'color_list', 'select',
                  'multiselect', 'boolean', 'url', 'secret', 'structured', 'date', 'datetime',
                ],
              },
              label: { type: 'string', description: 'Human-readable label shown to the client.' },
              help: { type: 'string' },
              required: { type: 'boolean' },
              constraints: { type: 'object' },
              schema: { type: 'object' },
              options: { type: 'array', items: { type: 'object' } },
              pattern: { type: 'string' },
              show_if: SHOW_IF_PROPERTY_SCHEMA,
            },
            required: ['key', 'type', 'label'],
          },
          minItems: 1,
          maxItems: 50,
        },
      },
      required: ['intake_id', 'items'],
    },
    // Mirrors IntakeCreated in client.ts, which callAddItems returns
    // unmodified (unlike define_intake, which trims out `items`).
    outputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: { type: 'string' },
        portal_url: { type: 'string' },
        status: { type: 'string', enum: ['draft', 'sent', 'in_progress', 'completed', 'archived'] },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'submitted', 'needs_revision', 'approved'] },
            },
          },
        },
        follow_up: FOLLOW_UP_SCHEMA,
        folder_id: { type: ['string', 'null'] },
      },
    },
  },

  {
    name: 'update_item',
    title: 'Edit an item',
    // Destructive because discard_submitted_value throws away an answer the client has already given.
    annotations: {
      title: 'Edit an item',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Change one item on an intake that is already with the client — its type, label, hint, whether it is required, and which file formats it accepts.

Reach for this when the field turns out to be the wrong shape: you asked for an image and the client only has their logo as a PDF, or what you asked for as a line of text is really a file. Widening the accepted formats or switching the type unblocks them without adding a duplicate item and waiving the original.

The item key cannot be changed — results come back under it, so renaming would break whatever reads them. Add a new item instead.

If the client has already answered and the change would make their answer invalid, the call fails and nothing is touched. Repeat it with discard_submitted_value: true to clear the answer and ask them again. A change that leaves their answer valid (a new label, a wider limit) never discards anything.

show_if can be set to add or change a condition, or to null to remove one — the controlling item it names may be anywhere else on the intake; the server checks that it resolves and that this item is still eligible to be conditional (assignee=client).`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: { type: 'string', description: 'Intake ID returned by define_intake.' },
        item_key: { type: 'string', description: 'Key of the item to change.' },
        type: {
          type: 'string',
          enum: [
            'text', 'longtext', 'file', 'file_list', 'image', 'color_list', 'select',
            'multiselect', 'boolean', 'url', 'secret', 'structured', 'date', 'datetime',
          ],
        },
        label: { type: 'string', description: 'Human-readable label shown to the client.' },
        help: { type: ['string', 'null'], description: 'Hint under the label. null clears it.' },
        required: { type: 'boolean' },
        constraints: {
          type: ['object', 'null'],
          description:
            'Same shape as define_intake, e.g. { "formats": ["svg","png","pdf"] } or { "min_date": "2026-01-01" }. null clears all constraints.',
        },
        options: { type: ['array', 'null'], items: { type: 'object' } },
        pattern: { type: ['string', 'null'] },
        show_if: {
          ...SHOW_IF_PROPERTY_SCHEMA,
          type: ['object', 'null'],
          description: SHOW_IF_PROPERTY_SCHEMA.description + ' Set to null to remove the condition.',
        },
        discard_submitted_value: {
          type: 'boolean',
          description: 'Go ahead even though it throws away what the client already sent. Only set this after the call has failed once for that reason.',
        },
      },
      required: ['intake_id', 'item_key'],
    },
    // updateItem (client.ts) types `item` as Record<string, unknown> — the API
    // does not publish a fixed contract for the item object it echoes back —
    // so only its presence as an object is asserted, not its exact fields.
    outputSchema: {
      type: 'object' as const,
      properties: {
        item: { type: 'object', additionalProperties: true },
        discarded_submitted_value: { type: 'boolean' },
      },
    },
  },

  {
    name: 'update_intake',
    title: 'Edit intake settings',
    // Not destructive: nothing an agent already has (item answers, files) is
    // discarded by any field here. Not idempotent: two identical calls each
    // re-plan the chase schedule from their own "now", so the second call has
    // an effect the first one didn't (the reminder times move again).
    annotations: {
      title: 'Edit intake settings',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Change settings on an intake that has already been sent — project name, due date, reminder cadence, quiet hours, which folder it's in, the client brief, or the client's name, phone, language, and timezone.

Use this instead of deleting and recreating the intake when a deadline moves or the chase cadence needs to change. If any of chase_schedule, chase_interval, chase_interval_unit, chase_at_time, max_reminders, respect_quiet_hours, due_date, or client.timezone is included, every pending reminder is cancelled and the schedule is re-planned from now — reminders already sent still count toward max_reminders. Raising max_reminders (or setting it to "unlimited") past the number already sent on a stalled intake reactivates it and resumes chasing.

The client's e-mail address cannot be changed here — the portal link and login are bound to it. Use manage_recipients to add, remove, or reinstate an address.

folder_id moves the intake to a different folder (an id from list_folders); set it to null to remove the intake from any folder. It never touches the chase schedule.

client_brief replaces the free-text brief shown to the client above the requested items; set it to null to clear it. Documents attached to the brief are managed via the dashboard or the REST endpoint POST /v1/intakes/:id/brief/files, not through this tool.

Fails if the intake is archived. At least one field must be given. Returns the full, updated intake object.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: { type: 'string', description: 'Intake ID returned by define_intake.' },
        owner_note: {
          type: ['string', 'null'],
          description: 'Private note, never shown to the client. null clears it.',
        },
        project_name: { type: 'string', description: 'Human-readable project name shown to the client.' },
        due_date: {
          type: ['string', 'null'],
          description: 'Deadline in YYYY-MM-DD format. null clears it.',
        },
        chase_schedule: {
          type: 'string',
          enum: ['default', 'gentle', 'aggressive', 'custom', 'off'],
          description:
            'Automated reminder cadence. default=T+2d,T+5d,T+9d,weekly. gentle=T+3d,T+8d,biweekly. aggressive=T+1d,T+3d,T+5d,every-other-day. custom=every chase_interval chase_interval_unit. off=no auto reminders.',
        },
        chase_interval: {
          type: 'number',
          description: 'How often to remind, only meaningful with chase_schedule="custom". Pair with chase_interval_unit.',
        },
        chase_interval_unit: {
          type: 'string',
          enum: ['minutes', 'hours', 'days'],
          description: 'Unit for chase_interval.',
        },
        chase_at_time: {
          type: ['string', 'null'],
          description:
            'Anchor reminders to this 24-hour local time in the client\'s timezone (e.g. "07:00"), overriding quiet hours. null clears it.',
        },
        max_reminders: {
          type: ['number', 'string'],
          description:
            'Cap on reminder attempts (1-1000), or "unlimited". Raising this above the number already sent reactivates a stalled intake.',
        },
        respect_quiet_hours: {
          type: 'boolean',
          description: "Whether reminders pause outside 08:00-19:00 in the client's timezone.",
        },
        client: {
          type: 'object',
          description: 'Client fields to change. Email cannot be changed here — use manage_recipients.',
          properties: {
            name: { type: 'string', description: 'Client name, used to address them in emails.' },
            phone: {
              type: ['string', 'null'],
              description: 'E.164 phone number (e.g. +420601123456) for SMS reminders. null clears it.',
            },
            language: { type: 'string', enum: ['cs', 'sk', 'pl', 'de', 'es', 'en'] },
            timezone: { type: 'string', description: 'IANA timezone, e.g. Europe/Prague.' },
          },
        },
        folder_id: {
          type: ['string', 'null'],
          description:
            'Move this intake to a different folder, using an id from list_folders. null removes it from ' +
            'any folder.',
        },
        client_brief: {
          type: ['string', 'null'],
          maxLength: 5000,
          description:
            'Free-text brief shown to the client at the top of the portal, above the requested items — ' +
            'information from you to them: an offer, instructions, or context. Up to 5000 characters. ' +
            'null clears it. Documents attached to the brief go through the REST endpoint ' +
            'POST /v1/intakes/:id/brief/files (dashboard or REST — not available through this MCP tool set).',
        },
      },
      required: ['intake_id'],
    },
    // updateIntake (client.ts) types its return as Record<string, unknown> —
    // "the full, updated intake object" per the description above, but this
    // client does not otherwise give it a fixed shape — so only "it is a
    // non-empty object" is asserted here, not its exact fields.
    outputSchema: {
      type: 'object' as const,
      additionalProperties: true,
      minProperties: 1,
    },
  },

  {
    name: 'manage_recipients',
    title: 'Manage intake recipients',
    // Destructive because action="remove" stops an address from receiving
    // anything further about the intake.
    annotations: {
      title: 'Manage intake recipients',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Add, remove, or reinstate a person who receives an intake's invite and reminders, alongside or instead of the primary client.

action="add" invites another address the same way also_notify does at define_intake time — its own message, its own bounce state; pass name to address it by name. action="remove" stops future reminders to that address. action="reinstate" is for a bounce that was wrong — the person did get the e-mail — and clears the bounce flag so reminders resume; if that address was the only one still being chased, the schedule is re-planned from now.

Fails if the address is not on the intake, or — for reinstate — if it never bounced in the first place.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        intake_id: { type: 'string', description: 'Intake ID returned by define_intake.' },
        action: {
          type: 'string',
          enum: ['add', 'remove', 'reinstate'],
          description: 'What to do with the address.',
        },
        email: { type: 'string', description: "The recipient's e-mail address." },
        name: {
          type: 'string',
          description: 'Their name, used to address their copy. Only used with action="add".',
        },
      },
      required: ['intake_id', 'action', 'email'],
    },
    // action="add"/"remove" pass through whatever addRecipient/removeRecipient
    // (client.ts) return, both typed Record<string, unknown> — no fixed
    // contract here. action="reinstate" has a real one (RecipientReinstated).
    // anyOf lets a caller that validates strictly accept whichever branch the
    // action it sent actually produces.
    outputSchema: {
      // MCP requires an object at the root of outputSchema; strict clients
      // (Glama's health check) reject the whole tools/list otherwise.
      type: 'object' as const,
      anyOf: [
        { type: 'object' as const, additionalProperties: true },
        {
          type: 'object' as const,
          properties: {
            email: { type: 'string' },
            bounced_at: { type: 'null' },
            still_chasing: { type: 'boolean' },
          },
        },
      ],
    },
  },

  {
    name: 'manage_webhook',
    title: 'Manage webhook endpoints',
    // Destructive because action "delete" removes an endpoint, and its signing secret cannot be recovered.
    annotations: {
      title: 'Manage webhook endpoints',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Register, list, or remove a webhook endpoint: a public HTTPS URL on the user's own service that BriefGate POSTs intake events to, as an alternative to polling get_intake_status. Webhook reference: https://briefgate.dev/docs/webhooks

The endpoint must be reachable from the internet over HTTPS. A URL that cannot receive (for example a process that runs only in a local terminal) produces failing deliveries while the intake looks watched, so without such a service polling get_intake_status is the working option.

action="create" returns a signing "secret" exactly once. The receiving service needs it to verify the signature on every delivery (verifyWebhookSignature from @briefgate/mcp/webhook), and it cannot be shown again. If it is ever exposed, there is no rotation in place — delete the endpoint and create a new one, which issues a fresh secret.

Events: intake.completed (all required items in — the one to act on), item.submitted (a single item arrived), client.viewed (the client opened the portal), chase.bounced (a reminder failed to deliver), intake.overdue (the due date passed with required items outstanding — the one to act on when work is blocked), intake.stalled (fires only when the intake sets max_reminders; without it this event never arrives).`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'list', 'delete'],
          description: 'What to do. "list" needs no other argument.',
        },
        url: {
          type: 'string',
          description: 'HTTPS endpoint to deliver to. Required for action="create".',
        },
        events: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'item.submitted',
              'intake.completed',
              'client.viewed',
              'chase.bounced',
              'intake.stalled',
              'intake.overdue',
            ],
          },
          description:
            'Events to receive. Required for action="create". For "tell me when the client is done", this is ["intake.completed"].',
        },
        format: {
          type: 'string',
          enum: ['raw', 'slack', 'discord'],
          description:
            'Payload shape. "raw" (default) is the signed BriefGate envelope; "slack" and "discord" post a message those services render directly.',
        },
        webhook_id: {
          type: 'string',
          description: 'Endpoint to remove. Required for action="delete".',
        },
      },
      required: ['action'],
    },
    // Each action produces a different, fixed shape (WebhookEndpoint variants
    // in client.ts) — anyOf lets a caller accept whichever one its action sent
    // actually returns, rather than forcing a single lowest-common-denominator
    // object.
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        {
          // action="create" — WebhookEndpoint & { secret }, plus the one-time
          // reminder callManageWebhook adds to the object it stringifies.
          type: 'object' as const,
          properties: {
            ...WEBHOOK_ENDPOINT_SCHEMA_PROPERTIES,
            secret: { type: 'string' },
            note: { type: 'string' },
          },
        },
        {
          // action="list"
          type: 'object' as const,
          properties: {
            webhooks: {
              type: 'array',
              items: {
                type: 'object',
                properties: WEBHOOK_ENDPOINT_SCHEMA_PROPERTIES,
              },
            },
          },
        },
        {
          // action="delete"
          type: 'object' as const,
          properties: { deleted: { type: 'boolean', enum: [true] } },
        },
      ],
    },
  },

  {
    name: 'list_folders',
    title: 'List folders',
    // Reads only.
    annotations: {
      title: 'List folders',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `List the folders in your account, used to group intakes by client or project.

Call this before create_folder or before setting folder_id on define_intake, update_intake, or list_intakes — reuse an existing folder for a returning client instead of creating a duplicate.

Returns { folders: [{ id, name, sort_order, intake_count, created_at }] }.`,
    inputSchema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
    // Mirrors FolderList / FolderSummary in client.ts.
    outputSchema: {
      type: 'object' as const,
      properties: {
        folders: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              sort_order: { type: 'number' },
              intake_count: { type: 'number' },
              created_at: { type: ['string', 'null'] },
            },
            required: ['id', 'name', 'sort_order', 'intake_count', 'created_at'],
          },
        },
      },
      required: ['folders'],
    },
  },

  {
    name: 'create_folder',
    title: 'Create a folder',
    // Adds a folder; nothing existing is touched.
    annotations: {
      title: 'Create a folder',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      // Every tool here reaches the BriefGate API over the network.
      openWorldHint: true,
    },
    description: `Create a new folder to group intakes, e.g. one per client.

Call list_folders first and reuse a matching folder — only create one when none of the existing folders fits. Fails with folder_exists if a folder with this name already exists; use list_folders to find it instead.

Returns the created folder { id, name, sort_order, intake_count, created_at }.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: {
          type: 'string',
          description: 'Folder name, e.g. the client\'s or project\'s name. Must be unique in your account.',
        },
      },
      required: ['name'],
    },
    // Mirrors FolderSummary in client.ts.
    outputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        sort_order: { type: 'number' },
        intake_count: { type: 'number' },
        created_at: { type: ['string', 'null'] },
      },
    },
  },

  {
    name: 'login',
    title: 'Sign in to BriefGate',
    // Not idempotent: a call while nothing is stored starts a brand new
    // device-authorization flow (a new code) rather than returning the same
    // result twice, and one call after the code was approved actually mutates
    // local state — it writes the credentials file.
    annotations: {
      title: 'Sign in to BriefGate',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    description: `Sign in without pasting an API key, the same way \`snyk_auth\` works: this opens a browser page where a human approves this device, then stores the issued key locally.

Call this whenever a tool reports "Not signed in" or that the stored key was revoked or expired.

This is a TWO-PHASE tool because approval can take minutes — longer than a single tool call should block for:
1. The first call starts the sign-in and returns immediately with a URL and a short code (e.g. "WDJB-MJHT"). Tell the user to open the URL and confirm the code; a browser is also opened automatically when possible.
2. Call \`login\` again (no arguments change) to check progress. While the human hasn't approved yet, it replies that it's still waiting. Once approved, the same call reports success and the key is saved — no further action needed, other tools start working immediately.

Do not wait silently for minutes on one call — call this tool again after telling the user to approve, and again if they say they've clicked Allow.

Has no effect if a key is already supplied via the \`--api-key\` flag or the \`BRIEFGATE_API_KEY\` environment variable — those always take priority over a locally stored one, so this tool says so instead of running the flow. Not available when this server is running as the shared hosted endpoint (mcp.briefgate.dev): there, connecting a client already triggers OAuth automatically.`,
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
    // No outputSchema: callLogin's result.text is human prose ("Open <url> and
    // confirm code ...", "Still waiting for approval", "Signed in as ..."),
    // not JSON, and its shape depends on which of the two phases produced it.
    // There is no stable field to constrain a client against.
  },
  {
    name: 'logout',
    title: 'Sign out of BriefGate',
    annotations: {
      title: 'Sign out of BriefGate',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      'Remove the API key `login` stored locally for this BriefGate server, and best-effort revoke it on the server too (a `DELETE /v1/keys/current` call using that same key). If the revoke call fails — no network, the API is unreachable — the local copy is still removed; the response says so and points at the BriefGate dashboard to revoke it there instead. Not available when this server is running as the shared hosted endpoint.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
    // No outputSchema, for the same reason as login: callLogout's result.text
    // is prose ("Signed out.", a network-failure note pointing at the
    // dashboard, ...), not a JSON value with a stable shape.
  },
];

// ─── Tool result type ─────────────────────────────────────────────────────────

export interface ToolResult {
  text: string;
  isError?: boolean;
  // Same value as `text` (parsed), for a tool whose TOOLS entry declares an
  // outputSchema. Only ever set on a success result — never populated
  // alongside isError, and never for a tool that has no outputSchema (login,
  // logout, and the branches of tools that skip it — see each entry's comment
  // in TOOLS for why).
  structuredContent?: Record<string, unknown>;
}

// ─── Idempotency key ──────────────────────────────────────────────────────────

// Derive a stable key from project name + client email + a canonical hash of
// the items list. Including items prevents two *different* intakes for the same
// client/project (e.g. a new project a year later with a different scope) from
// colliding on the server: same project_name + client but different items →
// different key → two distinct intakes. Retries with identical args still
// produce the same key, so the server correctly deduplicates them.
function deriveIdempotencyKey(
  projectName: string,
  clientEmail: string,
  items: Array<{ key: string; [k: string]: unknown }>,
): string {
  // Sort by key so insertion order doesn't affect the hash.
  const sortedItems = [...items].sort((a, b) => (a.key > b.key ? 1 : -1));
  const itemsFingerprint = createHash('sha256')
    .update(JSON.stringify(sortedItems))
    .digest('hex')
    .slice(0, 16);

  return createHash('sha256')
    .update(`${projectName}\0${clientEmail}\0${itemsFingerprint}`)
    .digest('hex')
    .slice(0, 40);
}

function validationError(issues: z.ZodIssue[]): ToolResult {
  const messages = issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
  return { text: `Validation error: ${messages}`, isError: true };
}

// The text is compact JSON on purpose: ChatGPT turns a long multi-line tool
// output into a line-numbered document and the model may read only its first
// lines, which hid submitted text values behind a file object's "url" line.
//
// Builds a ToolResult from a JSON-shaped value: the object is defined once and
// backs both the human-readable `text` (stringified, for clients that only
// read text) and `structuredContent` (the object itself, for clients that
// validate against a tool's outputSchema) — so the two can never drift apart.
// `value` is typed `object` rather than `Record<string, unknown>` because
// several client.ts return types (IntakeStatusResult, IntakeResults, ...) are
// interfaces without an index signature, which TypeScript does not consider
// assignable to Record<string, unknown> even though every field is present.
function jsonResult(value: object): ToolResult {
  return { text: JSON.stringify(value), structuredContent: value as Record<string, unknown> };
}

// ─── Execute functions ────────────────────────────────────────────────────────

const UNIT_MINUTES = { minutes: 1, hours: 60, days: 24 * 60 } as const;

/**
 * Things a caller asking for a fast cadence almost certainly wants to know, and
 * would otherwise only discover when the reminders stopped after three tries.
 *
 * These are returned to the calling agent rather than resolved here: whether to
 * nag a client hourly through the night is the developer's call, not ours, and
 * the agent is the one that can ask them.
 */
function cadenceNotices(input: z.infer<typeof defineIntakeSchema>): string[] {
  const out: string[] = [];
  if (input.chase_schedule !== 'custom') return out;

  const minutes =
    input.chase_interval === undefined
      ? undefined
      : input.chase_interval * UNIT_MINUTES[input.chase_interval_unit ?? 'days'];

  const subDaily = minutes !== undefined && minutes < UNIT_MINUTES.days;

  if (subDaily && input.max_reminders === undefined) {
    out.push(
      'Reminders stop after 3 attempts by default, so this cadence will be exhausted quickly and the intake ' +
        'will be marked stalled. Ask whether to raise the cap — pass max_reminders (1-1000), or "unlimited" ' +
        'to keep reminding until the client finishes. A bounce or spam complaint cancels the rest either way.',
    );
  }

  if (subDaily && input.respect_quiet_hours === undefined && input.chase_at_time === undefined) {
    out.push(
      "Quiet hours are on by default, so reminders only go out between 08:00 and 19:00 in the client's " +
        'timezone and this cadence pauses overnight. Ask whether reminders should also arrive outside those ' +
        'hours — pass respect_quiet_hours: false to send around the clock.',
    );
  }

  if (input.chase_at_time !== undefined) {
    out.push(
      `Reminders are anchored to ${input.chase_at_time} in the client's timezone. A time named explicitly ` +
        'overrides quiet hours, so it is used even if it falls outside 08:00-19:00.',
    );
  }

  return out;
}

export async function callDefineIntake(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = defineIntakeSchema.safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const { project_name, client, items, ...rest } = parsed.data;
  const idempotencyKey = deriveIdempotencyKey(project_name, client.email, items);

  const result = await createIntake(
    config,
    { project_name, client, items, ...rest },
    idempotencyKey,
  );

  const notices = cadenceNotices(parsed.data);

  return jsonResult({
    intake_id: result.intake_id,
    portal_url: result.portal_url,
    status: result.status,
    // Passed through rather than dropped: the tool description tells the
    // caller to act on this, and picking fields by hand here is what made
    // it invisible in 0.5.0 — the advice existed on the wire and never
    // reached the agent it was written for.
    ...(result.follow_up ? { follow_up: result.follow_up } : {}),
    // Same mistake, same fix: when an invitation limit is hit the API keeps
    // the intake as a draft and says so. With these two dropped, the agent
    // was left holding status "draft" and nothing to tell it the client had
    // never been emailed.
    ...(result.invitation_sent === false ? { invitation_sent: false as const } : {}),
    ...(result.note ? { note: result.note } : {}),
    ...(notices.length > 0 ? { notices } : {}),
  });
}

export async function callGetIntakeStatus(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = z.object({ intake_id: z.string().min(1) }).safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const result = await getIntakeStatus(config, parsed.data.intake_id);
  return jsonResult(result);
}

export async function callGetIntakeResults(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = z
    .object({
      intake_id: z.string().min(1),
      only_new: z.boolean().optional(),
      include_pending: z.boolean().optional(),
    })
    .safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const { intake_id, only_new, include_pending } = parsed.data;
  const result = await getIntakeResults(config, intake_id, {
    only_new: only_new ?? false,
    include_pending: include_pending ?? false,
  });
  return jsonResult(result);
}

export async function callRequestRevision(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = z
    .object({
      intake_id: z.string().min(1),
      item_key: z.string().min(1),
      note: z.string().min(1).max(2000),
    })
    .safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const result = await requestRevision(
    config,
    parsed.data.intake_id,
    parsed.data.item_key,
    parsed.data.note,
  );
  return jsonResult(result);
}

export async function callSendChase(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = z
    .object({
      intake_id: z.string().min(1),
      // The API still accepts "sms"; this client does not offer it. There is no
      // way for a customer to buy the credits an SMS spends, so an agent that
      // asked for one would get a 402 it could do nothing about.
      channel: z.enum(['email']).optional(),
    })
    .safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const result = await sendChase(config, parsed.data.intake_id, parsed.data.channel);
  return jsonResult(result);
}

export async function callListIntakes(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = z
    .object({
      status: z
        .enum(['draft', 'sent', 'in_progress', 'completed', 'archived'])
        .optional(),
      client_email: z.string().email().optional(),
      folder_id: z.union([z.string().min(1), z.literal('none')]).optional(),
      q: z.string().trim().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    })
    .safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const result = await listIntakes(config, parsed.data);
  return jsonResult(result);
}

export async function callAddItems(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = z
    .object({
      intake_id: z.string().min(1),
      items: z.array(itemDefinitionSchema).min(1).max(50),
    })
    .superRefine((v, ctx) => checkShowIfOrdering(v.items, ctx))
    .safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const result = await addItems(config, parsed.data.intake_id, parsed.data.items);
  return jsonResult(result);
}

export async function callUpdateItem(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = updateItemSchema.safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const { intake_id, item_key, ...changes } = parsed.data;
  const result = await updateItem(config, intake_id, item_key, changes);
  return jsonResult(result);
}

export async function callUpdateIntake(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = updateIntakeSchema.safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const { intake_id, ...changes } = parsed.data;
  const result = await updateIntake(config, intake_id, changes);
  return jsonResult(result);
}

export async function callManageRecipients(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = manageRecipientsSchema.safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);
  const { intake_id, action, email, name } = parsed.data;

  if (action === 'add') {
    const result = await addRecipient(config, intake_id, { email, ...(name !== undefined && { name }) });
    return jsonResult(result);
  }
  if (action === 'remove') {
    const result = await removeRecipient(config, intake_id, email);
    return jsonResult(result);
  }
  const result = await reinstateRecipient(config, intake_id, email);
  return jsonResult(result);
}

// ─── Dispatch ─────────────────────────────────────────────────────────────────

export async function callManageWebhook(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = z
    .object({
      action: z.enum(['create', 'list', 'delete']),
      url: z.string().min(1).optional(),
      events: z
        .array(
          z.enum([
            'item.submitted',
            'intake.completed',
            'client.viewed',
            'chase.bounced',
            'intake.stalled',
            'intake.overdue',
          ]),
        )
        .min(1)
        .optional(),
      format: z.enum(['raw', 'slack', 'discord']).optional(),
      webhook_id: z.string().min(1).optional(),
    })
    .strict()
    .safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);
  const { action, url, events, format, webhook_id: webhookId } = parsed.data;

  // Checked here rather than in the schema so the message names the action the
  // caller actually asked for; a discriminated union would report the failure
  // against every branch at once.
  if (action === 'create') {
    if (!url || !events) {
      return { text: 'manage_webhook action="create" needs both `url` and `events`.', isError: true };
    }
    const created = await createWebhook(config, { url, events, ...(format ? { format } : {}) });
    return jsonResult({
      ...created,
      note: 'Store `secret` now — it verifies every delivery signature and is returned only on creation.',
    });
  }

  if (action === 'delete') {
    if (!webhookId) {
      return { text: 'manage_webhook action="delete" needs `webhook_id`.', isError: true };
    }
    return jsonResult(await deleteWebhook(config, webhookId));
  }

  return jsonResult(await listWebhooks(config));
}

// ─── folders ────────────────────────────────────────────────────────────────

export async function callListFolders(
  config: BriefGateConfig,
  _args: unknown,
): Promise<ToolResult> {
  const result = await listFolders(config);
  return jsonResult(result);
}

export async function callCreateFolder(
  config: BriefGateConfig,
  args: unknown,
): Promise<ToolResult> {
  const parsed = createFolderSchema.safeParse(args);
  if (!parsed.success) return validationError(parsed.error.issues);

  const result = await createFolder(config, parsed.data.name);
  return jsonResult(result);
}

// ─── login / logout ────────────────────────────────────────────────────────
//
// Unlike every other tool here, these never send the account's own API key
// as a Bearer token (login talks to the unauthenticated device-authorization
// endpoints; logout sends the key being revoked, not config.apiKey) — they
// must work with no API key configured at all, that's the whole point.

async function callLogin(config: BriefGateConfig, context: ToolContext): Promise<ToolResult> {
  if (config.apiKeySource === 'flag' || config.apiKeySource === 'env' || config.apiKeySource === 'header') {
    const via =
      config.apiKeySource === 'flag'
        ? '--api-key'
        : config.apiKeySource === 'env'
          ? 'the BRIEFGATE_API_KEY environment variable'
          : 'the Authorization header this request was sent with';
    return {
      text: `An API key is already configured via ${via} — it always takes priority, so login would have no effect. Remove it first to sign in with a different account.`,
    };
  }
  const clientName = `${context.clientName ?? 'MCP client'} on ${hostname()}`;
  const result = await login({ baseUrl: config.baseUrl, clientName });
  if (result.apiKey) {
    // Update the shared config object in place so the very next tool call in
    // this same process picks up the new key immediately. Without this, a
    // long-running stdio session would report "Signed in" and then every
    // following tool call would still say "Not signed in" until restarted —
    // `login` saved the key to disk, but nothing had re-read it into memory.
    config.apiKey = result.apiKey;
    config.apiKeySource = 'file';
  }
  return { text: result.text };
}

async function callLogout(config: BriefGateConfig): Promise<ToolResult> {
  return { text: await logout(config.baseUrl) };
}

// ─── Dispatch ─────────────────────────────────────────────────────────────────

export interface ToolContext {
  /** MCP client name from `initialize`, used only to label the login device. */
  clientName?: string;
}

export async function executeTool(
  name: string,
  config: BriefGateConfig,
  args: unknown,
  context: ToolContext = {},
): Promise<ToolResult> {
  switch (name) {
    case 'define_intake':
      return callDefineIntake(config, args);
    case 'get_intake_status':
      return callGetIntakeStatus(config, args);
    case 'get_intake_results':
      return callGetIntakeResults(config, args);
    case 'request_revision':
      return callRequestRevision(config, args);
    case 'send_chase':
      return callSendChase(config, args);
    case 'list_intakes':
      return callListIntakes(config, args);
    case 'add_items':
      return callAddItems(config, args);
    case 'update_item':
      return callUpdateItem(config, args);
    case 'update_intake':
      return callUpdateIntake(config, args);
    case 'manage_recipients':
      return callManageRecipients(config, args);
    case 'manage_webhook':
      return callManageWebhook(config, args);
    case 'list_folders':
      return callListFolders(config, args);
    case 'create_folder':
      return callCreateFolder(config, args);
    case 'login':
      return callLogin(config, context);
    case 'logout':
      return callLogout(config);
    default:
      return { text: `Unknown tool: ${name}`, isError: true };
  }
}
